import { defaultConfig, matchRule, ruleKey, validateConfig } from "./handoff-rules.js";
import { digest, HandoffStore, isAdminMessage, readState, requestCount, workSnapshot, workWatermark } from "./handoff-store.js";

export class ContinuationBlocked extends Error {
  constructor(message) { super(message); this.name = "ContinuationBlocked"; }
}
const REMIND_EVERY = 5;
const locked = state => ["frozen", "prepared", "created", "accepted"].includes(state.phase);
const root = agent => agent?.session?.header?.origin !== "subagent" && !(agent?.session?.header?.delegationDepth > 0);
const budgetRecovery = "For a missing or stale summary before target preparation, raise rolloverAt (and limit, if the estimate already reaches it) so that checkpointAt < rolloverAt < limit with rolloverAt above the estimated request count, then resubmit the source input.";
const deliveryRecovery = "For delivery/persistence/background failures, fix the cause, restore frozen source choices, then save mode off and back to auto (or remind after explicit manual recovery) to retry without a source model request.";
const recovery = budgetRecovery + " " + deliveryRecovery + " A transferred source stays blocked; copy/forward any retained input notice to its target.";
const waitingRecovery = "A valid checkpoint is saved; delivery starts automatically once source and background work are idle. No threshold change is needed.";
const transferredRecovery = state => "本会话已自动接续到新会话 " + state.targetSessionId + "，源会话不会恢复；请打开该新会话继续任务，旧会话中保留的输入可复制或转发过去。调高阈值或关闭规则都无法让本会话恢复。";

export class HandoffRuntime {
  constructor(host, getConfig = defaultConfig) {
    this.host = host; this.getConfig = getConfig;
    this.store = new HandoffStore(session => host.flush(session), (session, data) => host.record(session, data));
    this.jobs = new Map(); this.pendingDispatches = new Map(); this.disposed = false;
  }
  rule(agent, selection = this.host.selection(agent)) {
    return matchRule(validateConfig(this.getConfig()), selection);
  }
  status(agent) {
    const state = readState(agent.session);
    const selection = this.host.selection(agent);
    let rule; let configurationError;
    try { rule = this.rule(agent, selection); } catch (error) { configurationError = error.message; }
    return { ...state, selection, rule: rule ?? null, configurationError, estimatedRequests: requestCount(agent.session, selection), ...workSnapshot(agent.session), countBasis: "Host model dispatch attempts including retries; conservative estimate, not a supplier balance", recovery: this.recoveryFor(agent, state) };
  }
  recoveryFor(agent, state = readState(agent.session)) {
    if (state.phase === "accepted") return transferredRecovery(state);
    if (state.plan) return deliveryRecovery;
    let rule = null;
    try { rule = this.rule(agent); } catch {}
    if (rule?.mode === "auto" && this.checkpointValid(agent, state)) return waitingRecovery;
    return recovery;
  }
  async releaseForeignFrozen(agent, state, selection) {
    if (state.phase !== "frozen" || state.plan) return state;
    let rule;
    try { rule = this.rule(agent, selection); } catch { return state; }
    if (rule?.mode === "auto" || state.checkpoint?.route === ruleKey(selection)) return state;
    return this.store.update(agent.session, value => {
      if (value.phase !== "frozen" || value.plan) return;
      value.phase = "blocked"; value.manualRequested = false; value.reason = null; value.summaryRequest = null; value.grace = null;
    });
  }
  async notice(agent, key, text) {
    const state = readState(agent.session);
    if (state.notices.includes(key)) return;
    await this.store.update(agent.session, value => {
      if (!value.notices.includes(key)) {
        value.notices.push(key);
        value.lastNotice = text;
        this.host.notice(agent, text);
      }
    });
  }
  budgetNote(agent) {
    const estimated = requestCount(agent.session, this.host.selection(agent));
    let rule = null;
    try { rule = this.rule(agent); } catch {}
    const current = rule ? " Current limit/checkpointAt/rolloverAt: " + rule.limit + "/" + rule.checkpointAt + "/" + rule.rolloverAt + "." : " No matching rule.";
    return " Estimated requests: " + estimated + "." + current + " Workable from here: checkpointAt " + estimated + ", rolloverAt " + (estimated + 2) + ", limit " + (estimated + 3) + ".";
  }
  async block(agent, reason, messages = []) {
    await this.store.update(agent.session, state => {
      if (!locked(state)) state.phase = "blocked";
      state.reason = reason;
      const ids = new Set(state.pendingMessages.map(message => message.id ?? digest(message)));
      for (const message of messages.filter(message => !isAdminMessage(message))) {
        const id = message.id ?? digest(message);
        if (!ids.has(id)) { state.pendingMessages.push(structuredClone(message)); ids.add(id); }
      }
    });
    const state = readState(agent.session);
    if (state.phase === "accepted") {
      await this.notice(agent, "blocked:transferred:" + state.targetSessionId, transferredRecovery(state));
      if (state.pendingMessages.length) await this.notice(agent, "pending:" + digest(state.pendingMessages), "本会话已接续到新会话 " + state.targetSessionId + "，以下输入已保留，可复制或转发到该新会话（原消息身份保持不变）：\n" + JSON.stringify(state.pendingMessages));
      return;
    }
    const location = state.targetSessionId ? " Target=" + state.targetSessionId + "; delivery phase=" + state.phase + "." : "";
    const budget = /checkpoint|rollover/.test(reason) ? this.budgetNote(agent) : "";
    await this.notice(agent, "blocked:" + reason, "Continuation blocked: " + reason + "." + location + budget + " " + this.recoveryFor(agent, state));
    if (state.pendingMessages.length) await this.notice(agent, "pending:" + digest(state.pendingMessages), "Retained source inputs (copy/forward these to the continuation target when applicable; original identities preserved):\n" + JSON.stringify(state.pendingMessages));
  }
  checkpointValid(agent, state = readState(agent.session)) {
    const cp = state.checkpoint;
    const work = workSnapshot(agent.session, state.pendingMessages);
    return cp && !work.pendingToolCalls.length && cp.sourceSessionId === agent.id && cp.route === ruleKey(this.host.selection(agent)) && cp.sha256 === digest(cp.summary) && cp.watermark === work.watermark;
  }
  async preStep(payload, next) {
    const { agent, messages, modelSelection } = payload;
    if (!root(agent)) return next();
    let rule;
    try { rule = this.rule(agent, modelSelection); } catch (error) {
      await this.block(agent, error.message, messages); return { kind: "reject" };
    }
    let state = await this.releaseForeignFrozen(agent, readState(agent.session), modelSelection);
    const count = requestCount(agent.session, modelSelection);
    if (state.phase === "frozen" && !state.plan && rule?.mode === "auto" && count < rule.rolloverAt && !this.checkpointValid(agent, state)) {
      state = await this.store.update(agent.session, value => { value.phase = "blocked"; value.manualRequested = false; });
    }
    const overBudget = rule?.mode === "auto" && count >= rule.rolloverAt;
    const deliverable = overBudget && this.checkpointValid(agent, state);
    const spent = overBudget && !deliverable && state.grace?.route === ruleKey(modelSelection) && state.grace.rolloverAt === rule.rolloverAt;
    if (locked(state) || deliverable || spent) {
      const reason = state.phase === "accepted" ? "source already transferred to " + state.targetSessionId : deliverable ? "rollover budget reached" : "missing or stale checkpoint";
      await this.block(agent, reason, messages);
      if (!spent) this.schedule(agent);
      return { kind: "reject" };
    }
    const decision = await next();
    if (decision.kind !== "enter") return decision;
    if (state.pendingMessages.length) {
      decision.messages = [...state.pendingMessages, ...decision.messages.filter(message => !state.pendingMessages.some(saved => saved.id === message.id))];
      await this.store.update(agent.session, value => { value.pendingMessages = []; value.reason = null; value.phase = "running"; });
    }
    if (!rule || rule.mode !== "auto") return decision;
    const final = count >= rule.rolloverAt - 1;
    const earlySaved = state.checkpoint?.sourceSessionId === agent.id && state.checkpoint.route === ruleKey(modelSelection) && state.checkpoint.estimatedRequests >= rule.checkpointAt;
    if (count >= rule.checkpointAt - 1 && (!state.summaryRequest || (final && !state.summaryRequest.final)) && (final || !earlySaved)) {
      const watermark = workWatermark(agent.session, decision.messages);
      const instruction = this.summaryInstruction(watermark, final);
      await this.store.update(agent.session, value => { value.summaryRequest = { watermark, final }; });
      decision.messages = [...decision.messages, this.host.message(instruction)];
    }
    return decision;
  }
  summaryInstruction(watermark, final) {
    return `${final ? "Final continuation checkpoint required before rollover." : "Save an early continuation checkpoint, then continue the task."} Call save_continuation_checkpoint with watermark ${watermark} and a concise self-contained summary: user goal and constraints, settled decisions and reasons, exact files/symbols and evidence, completed work, open tasks and blocked inputs, next concrete action. Preserve old history; do not fork. If work has changed, call continuation_status to obtain its current watermark. In PTC use an administrative-only run_code program: const raw = await tools.continuation_status({}); const status = typeof raw === "string" ? JSON.parse(raw) : raw; return await tools.save_continuation_checkpoint({ summary: "YOUR COMPLETE SUMMARY", watermark: status.watermark }); Do not mix other tools, filesystem or process work into that program. Separate administrative status and save wrappers also work. The final checkpoint concludes the source turn; early checkpoints do not.`;
  }
  async turnStopping(agent) {
    if (!root(agent) || this.disposed) return;
    let rule;
    try { rule = this.rule(agent); } catch (error) { await this.block(agent, error.message); return; }
    if (rule?.mode !== "auto") return;
    const count = requestCount(agent.session, this.host.selection(agent));
    const checkpoint = readState(agent.session).checkpoint;
    const earlySaved = checkpoint?.sourceSessionId === agent.id && checkpoint.route === ruleKey(rule) && checkpoint.estimatedRequests >= rule.checkpointAt;
    if (count >= rule.rolloverAt) {
      const valid = this.checkpointValid(agent, readState(agent.session));
      await this.block(agent, valid ? "rollover budget reached" : "missing or stale checkpoint");
      if (valid) this.schedule(agent);
    } else if (count >= rule.checkpointAt && (!earlySaved || count >= rule.rolloverAt - 1)) {
      const watermark = workWatermark(agent.session);
      await this.store.update(agent.session, value => { value.summaryRequest = { watermark, final: count >= rule.rolloverAt - 1 }; });
      agent.steer(this.host.message(this.summaryInstruction(watermark, count >= rule.rolloverAt - 1)));
    }
  }
  settled({ agent, frame }) {
    if (frame.type !== "end") return;
    const pending = this.pendingDispatches.get(agent.id);
    this.pendingDispatches.delete(agent.id);
    if (!pending || frame.outcome.kind !== "committed") return;
    try { this.host.record(agent.session, { kind: "settlement", route: pending.route, number: pending.number, seq: frame.outcome.seq }); } catch (error) { this.host.logError(error); }
  }
  async *stream(options, next) {
    const agent = this.host.agent(options.sessionId);
    if (!agent || !root(agent) || !this.host.isAgentLoopRequest(options)) { yield* next(); return; }
    const state = await this.releaseForeignFrozen(agent, readState(agent.session), options);
    if (locked(state)) throw new ContinuationBlocked("Source transferred or frozen for continuation; use continuation_status and its target session.");
    let rule;
    try { rule = this.rule(agent, options); } catch (error) { await this.block(agent, error.message); throw new ContinuationBlocked(error.message); }
    if (!rule || rule.mode === "off") { yield* next(); return; }
    const count = requestCount(agent.session, options);
    let graceDispatch = false;
    if (rule.mode === "auto" && count >= rule.rolloverAt) {
      if (this.checkpointValid(agent, state)) {
        await this.block(agent, "rollover budget reached during retry"); this.schedule(agent);
        throw new ContinuationBlocked("Continuation rollover reached; retry was blocked before dispatch. " + recovery);
      }
      if (state.grace?.route === ruleKey(options) && state.grace.rolloverAt === rule.rolloverAt) {
        await this.block(agent, "missing or stale checkpoint during retry");
        throw new ContinuationBlocked("Continuation rollover reached; this request is blocked until a checkpoint is saved. " + recovery);
      }
      await this.store.update(agent.session, value => { value.grace = { route: ruleKey(options), rolloverAt: rule.rolloverAt, at: count }; });
      graceDispatch = true;
    }
    const number = await this.store.reserve(agent.session, options, rule.mode === "auto" && !graceDispatch ? rule.rolloverAt : Infinity);
    this.pendingDispatches.set(agent.id, { route: ruleKey(options), number });
    if (count + 1 >= rule.checkpointAt) await this.notice(agent, "checkpoint:" + ruleKey(rule), `Continuation: approximately ${count + 1} host attempts; checkpointAt=${rule.checkpointAt}, rolloverAt=${rule.rolloverAt}, estimated limit=${rule.limit}. Mode=${rule.mode}. Inspect continuation_status for checkpoint and recovery details, and open a new session (or compact the context) before the estimate reaches the limit.`);
    if (rule.mode === "remind" && count + 1 >= rule.rolloverAt) {
      const bucket = Math.floor((count + 1 - rule.rolloverAt) / REMIND_EVERY);
      await this.notice(agent, "rollover:" + ruleKey(rule) + ":" + bucket, "Continuation reminder: configured rollover threshold reached (" + (count + 1) + " host attempts, rolloverAt=" + rule.rolloverAt + "). Remind mode never blocks, requests a summary, or creates a target; it repeats every " + REMIND_EVERY + " requests while the estimate stays at or above the threshold." + (count + 1 >= rule.limit ? " The estimate has reached the configured limit=" + rule.limit + ": open a new session or compact the context to continue." : " Open a new session or compact the context when you are ready to continue."));
    }
    yield* next();
  }
  async saveCheckpoint(agent, args, exec) {
    if (!root(agent)) throw new ContinuationBlocked("Checkpoint requires an ordinary root session.");
    const rule = this.rule(agent);
    if (!rule || rule.mode === "off") throw new ContinuationBlocked("Enable a matching continuation rule before saving a checkpoint.");
    if (typeof args.summary !== "string" || !args.summary.trim() || Buffer.byteLength(args.summary) > 24576) throw new TypeError("Checkpoint summary must contain 1 to 24576 UTF-8 bytes.");
    const work = workSnapshot(agent.session);
    if (work.pendingToolCalls.length) throw new ContinuationBlocked("Checkpoint cannot include pending tool work; wait for all non-administrative calls to settle, then refresh continuation_status.");
    const watermark = work.watermark;
    if (args.watermark !== watermark) throw new ContinuationBlocked("Checkpoint watermark is stale; call continuation_status and summarize all current work before retrying.");
    const count = requestCount(agent.session, this.host.selection(agent));
    const final = count >= rule.rolloverAt;
    await this.store.update(agent.session, state => {
      if (locked(state)) throw new ContinuationBlocked("Source already frozen for delivery.");
      state.checkpoint = { sourceSessionId: agent.id, route: ruleKey(rule), summary: args.summary.trim(), sha256: digest(args.summary.trim()), watermark, estimatedRequests: count };
      state.summaryRequest = null;
      state.grace = null;
      state.reason = null;
      if (final && rule.mode === "auto") { state.phase = "frozen"; state.manualRequested = false; }
    });
    if (final && rule.mode === "auto") { exec.concludeTurn(); this.schedule(agent); }
    return { ok: true, saved: true, final, watermark, estimatedRequests: count, action: final && rule.mode === "auto" ? "Waiting for source and background work to become idle before delivery" : "Continue the task; refresh the checkpoint before rollover" };
  }
  async requestContinuation(agent, exec) {
    if (!root(agent)) throw new ContinuationBlocked("Continuation requires an ordinary root session.");
    const rule = this.rule(agent);
    const state = readState(agent.session);
    if (state.phase === "accepted") return this.status(agent);
    if (!rule || rule.mode === "off") throw new ContinuationBlocked("Enable a continuation rule before manual recovery.");
    if (!this.checkpointValid(agent)) throw new ContinuationBlocked("Missing or stale checkpoint. " + recovery);
    await this.block(agent, "manual continuation requested");
    await this.store.update(agent.session, value => { value.phase = "frozen"; value.manualRequested = true; });
    exec.concludeTurn(); this.schedule(agent, true);
    return { ok: true, queued: true, action: "Wait for idle and inspect continuation_status; queued is not target delivery or a model answer" };
  }
  schedule(agent, manual = false) {
    if (this.disposed || this.jobs.has(agent.id)) return this.jobs.get(agent.id);
    const job = Promise.resolve().then(() => this.continueIdle(agent, manual)).catch(async error => {
      try { await this.block(agent, error.message); } catch (persistError) { this.host.logError(persistError); }
    }).finally(() => this.jobs.delete(agent.id));
    this.jobs.set(agent.id, job); return job;
  }
  async continueIdle(agent, manual = false) {
    if (!root(agent) || this.disposed) return;
    await agent.whenIdle();
    if (this.disposed) return;
    const rule = this.rule(agent);
    const state = readState(agent.session);
    if (state.phase === "accepted") return;
    if (!rule || rule.mode === "off" || (rule.mode !== "auto" && !manual && !state.manualRequested)) return;
    if (!locked(state) && !manual && (rule?.mode !== "auto" || requestCount(agent.session, this.host.selection(agent)) < rule.rolloverAt)) return;
    await agent.runMaintenance(async signal => {
      signal?.throwIfAborted();
      if (this.disposed) return;
      const activity = await this.host.activity(agent.id);
      if (activity.length) { await this.block(agent, "active background work: " + JSON.stringify(activity)); return; }
      if (!this.checkpointValid(agent)) { await this.block(agent, "missing or stale checkpoint"); return; }
      await this.host.deliver(agent, this.store, signal, () => {
        const latestRule = this.rule(agent);
        const latest = readState(agent.session);
        if (!latestRule || latestRule.mode === "off" || (latestRule.mode !== "auto" && !manual && !latest.manualRequested)) throw new ContinuationBlocked("Delivery paused by current continuation settings");
        if (!this.checkpointValid(agent, latest)) throw new ContinuationBlocked("Checkpoint changed before target prompt; no delivery admitted");
      });
    });
  }
  dispose() { this.disposed = true; this.host.dispose?.(); }
}
