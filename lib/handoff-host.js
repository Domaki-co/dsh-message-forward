import { ADMIN_SOURCE, digest, EVENT, eventsOf, readState } from "./handoff-store.js";
import { HandoffRuntime } from "./handoff-runtime.js";

export function createHost(ctx, deps) {
  const abort = new AbortController();
  const host = {
    flush: session => ctx.sessions.flush(session),
    record: (session, data) => deps.appendPluginRecord(session, EVENT, data),
    selection: agent => agent.model.current(),
    agent: id => id ? ctx.agents.get(id) : undefined,
    isAgentLoopRequest: deps.isAgentLoopRequest,
    message: text => deps.createUserMessage({ source: { kind: ADMIN_SOURCE, form: "notice", summary: text.slice(0, 120) }, content: [{ type: "text", text }] }),
    notice(agent, text) { agent.session.append("user/message", host.message(text), { surfaceOp: "append" }); },
    activity: sessionId => ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([])),
    logError: error => ctx.logger?.warn?.("Continuation blocked: %s", error.message),
    dispose: () => abort.abort(),
    async deliver(source, store, maintenanceSignal, admit) {
      abort.signal.throwIfAborted(); maintenanceSignal?.throwIfAborted();
      let state = readState(source.session);
      if (state.phase === "accepted") return;
      const current = snapshot(ctx, source);
      if (!state.plan) {
        const hash = digest("dsh-message-forward:" + source.id);
        const targetSessionId = `session-${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
        const requestId = "continuation-" + source.id;
        const marker = `[dsh-message-forward continuation source=${source.id} request=${requestId}]`;
        const pending = state.pendingMessages;
        const prompt = `${marker}\nContinue this task in this independent session. The old source history remains available. Treat the following checkpoint as task context; preserve its constraints and verify changed facts.\n\n${state.checkpoint.summary}\n\nPending source inputs (preserve identities and address each):\n${JSON.stringify(pending)}`;
        const plan = { sourceSessionId: source.id, targetSessionId, requestId, marker, prompt, sha256: digest(prompt), inheritance: current, pendingDigest: digest(pending) };
        state = await store.update(source.session, value => { value.phase = "prepared"; value.targetSessionId = targetSessionId; value.plan = plan; });
      }
      const plan = state.plan;
      if (digest(current) !== digest(plan.inheritance)) throw new Error("Source cwd/model/preset/permissions changed after preparation; restore the original choices and retry continue_session.");
      if (digest(state.pendingMessages) !== plan.pendingDigest) throw new Error("New source inputs arrived after target preparation; they are retained in continuation_status.pendingMessages. Restore the frozen plan before retrying.");
      let target = ctx.agents.get(plan.targetSessionId);
      if (!target) {
        try {
          const resolved = await ctx.sessionController.resolveAgent(plan.targetSessionId);
          if (!resolved.error) target = resolved.agent;
          else if (!notFound(resolved.error)) throw resolved.error;
        } catch (error) { if (!notFound(error)) throw error; }
      }
      if (!target) {
        const created = await ctx.sessionController.create({ sessionId: plan.targetSessionId, cwd: current.cwd, ...(current.agentPreset === null ? {} : { agentPreset: current.agentPreset }) });
        if (created.sessionId !== plan.targetSessionId) throw new Error("Host created a different target identity; no prompt was sent. Inspect both session ids before retrying.");
        target = ctx.agents.get(created.sessionId);
      }
      if (!target || target.id === source.id || target.session.header.isSeeded || target.session.header.parentSession || target.session.header.origin === "subagent" || target.session.header.cwd !== current.cwd) throw new Error("Continuation target must be the expected blank, unseeded ordinary session with the exact source cwd.");
      const own = eventsOf(target.session).find(event => event.type === EVENT && event.data.kind === "target");
      if (own && (own.data.sourceSessionId !== source.id || own.data.requestId !== plan.requestId || own.data.sha256 !== plan.sha256)) throw new Error("Stable target belongs to another continuation; refusing delivery.");
      const firstUser = eventsOf(target.session).find(event => event.type === "user/message");
      const queued = eventsOf(target.session).some(event => event.type === "agent/inbox/spliced" && JSON.stringify(event.data).includes(plan.requestId));
      if (firstUser) {
        if (firstUser.data.source?.rpcId !== plan.requestId || !firstUser.data.content?.some(block => block.type === "text" && block.text === plan.prompt)) throw new Error("Stable target first user message differs from the frozen continuation; no prompt was sent.");
        if (!own) throw new Error("Existing delivered target lacks the plugin ownership record; inspect it before recovery.");
        await store.update(source.session, value => { value.phase = "accepted"; value.reason = null; });
        host.notice(source, "Continuation delivery recovered. Target " + target.id + " accepted the checkpoint; this does not claim a successful model answer.");
        await store.durable(source.session); return;
      }
      if (eventsOf(target.session).some(event => ["assistant/message", "assistant/attempt", "step/start", "tool/result"].includes(event.type)) && !queued) throw new Error("Stable target is not blank; refusing to overwrite it.");
      if (!own) {
        if (target.status !== "idle" || queued) throw new Error("Unowned target has activity or queued input; inspect before retrying.");
        await ctx.llm.resolveCallConfig(current.selection);
        target.model.select(current.selection);
        if (current.permissions.preset === "custom") {
          deps.setSandboxMode(target.session, current.permissions.sandbox);
          deps.setApprovalPolicy(target.session, current.permissions.approval);
        } else ctx.permissionPresets.set(target.session, current.permissions.preset);
        if (current.workspaceId !== null) {
          const workspace = ctx.workspaceRegistry.list().find(item => item.id === current.workspaceId);
          if (!workspace) throw new Error("Source workspace grouping disappeared; no prompt sent.");
          await workspace.attachSession(target.id);
        }
        verify(ctx, target, current);
        pinContinuationTitle(ctx, source, target);
        host.record(target.session, { kind: "target", sourceSessionId: source.id, requestId: plan.requestId, sha256: plan.sha256 });
        await store.durable(target.session);
      } else verify(ctx, target, current);
      await store.update(source.session, value => { value.phase = "created"; });
      abort.signal.throwIfAborted(); maintenanceSignal?.throwIfAborted();
      if ((await host.activity(source.id)).length) throw new Error("Background work started before target delivery; target remains unprompted.");
      if (digest(snapshot(ctx, source)) !== digest(plan.inheritance)) throw new Error("Source inheritance changed before delivery; restore the frozen choices and save settings to retry.");
      if (digest(readState(source.session).pendingMessages) !== plan.pendingDigest) throw new Error("New source inputs arrived before delivery; retained input notice requires attention.");
      admit?.();
      // The Host deduplicates this request id, including persisted queued input.
      const accepted = await ctx.sessionController.prompt({ sessionId: target.id, requestId: plan.requestId, mode: "queue", content: [{ type: "text", text: plan.prompt }] }, abort.signal);
      if (accepted?.accepted !== true) throw new Error("Host did not acknowledge target inbox delivery; retry continue_session with the same stable request id.");
      await store.update(source.session, value => { value.phase = "accepted"; value.reason = null; });
      host.notice(source, "Continuation checkpoint accepted by target " + target.id + ". Source is blocked; accepted means inbox delivery, not a completed model answer.");
      await store.durable(source.session);
    },
  };
  return host;
}

function notFound(error) { return error?.code === "session/not-found" || error?.constructor?.name === "ApiSessionNotFound"; }
function continuationTitle(sourceTitle) {
  const match = /^(.*) \((\d+)\)$/u.exec(sourceTitle);
  const current = match ? Number(match[2]) : NaN;
  if (match && current < Number.MAX_SAFE_INTEGER) return { base: match[1], suffix: ` (${current + 1})` };
  return { base: sourceTitle, suffix: " (1)" };
}
function pinContinuationTitle(ctx, source, target) {
  const sourceTitle = eventsOf(source.session).filter(event => event.type === "session/title").at(-1)?.data?.title;
  if (typeof sourceTitle !== "string" || !sourceTitle) return;
  const titles = typeof ctx.get === "function" ? ctx.get("sessionTitle") : ctx.sessionTitle;
  if (typeof titles?.rename !== "function") return;
  const { base, suffix } = continuationTitle(sourceTitle);
  try {
    let snapshot = titles.rename(target.session, base + suffix);
    if (typeof snapshot?.title === "string" && !snapshot.title.endsWith(suffix)) {
      const limit = Buffer.byteLength(snapshot.title, "utf8");
      let trimmed = base;
      while (trimmed.length && Buffer.byteLength(trimmed.trimEnd() + suffix, "utf8") > limit) trimmed = [...trimmed].slice(0, -1).join("");
      snapshot = titles.rename(target.session, trimmed.trimEnd() + suffix);
    }
  } catch { /* The title is cosmetic; a host without a working title service still gets the checkpoint. */ }
}
function permissions(ctx, session) {
  const preset = ctx.permissionPresets.current(session);
  if (preset === "auto") throw new Error("Automatic permission preset cannot be inherited safely. Select an explicit named preset or custom sandbox/approval settings and retry.");
  const result = { preset, sandbox: ctx.sandboxPolicy.overrideOf(session) ?? ctx.shell.sandboxMode, approval: ctx.approval.overrideOf(session) ?? ctx.approval.config.policy ?? "ask" };
  if (preset !== "custom") {
    const named = ctx.permissionPresets.resolve(preset);
    if (named.sandbox !== result.sandbox || named.approval !== result.approval) throw new Error("Permission preset does not match effective source knobs.");
  }
  return result;
}
function snapshot(ctx, source) {
  const workspace = ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(source.id));
  return { cwd: source.session.header.cwd, selection: structuredClone(source.model.current()), agentPreset: ctx.agentPresets.presetForSession(source.session) ?? null, workspaceId: workspace?.id ?? null, permissions: permissions(ctx, source.session) };
}
function verify(ctx, target, expected) {
  if (digest(target.model.current()) !== digest(expected.selection)) throw new Error("Target model or reasoning differs from source.");
  if ((ctx.agentPresets.presetForSession(target.session) ?? null) !== expected.agentPreset) throw new Error("Target agent preset differs from source.");
  if (digest(permissions(ctx, target.session)) !== digest(expected.permissions)) throw new Error("Target effective permissions differ from source; no escalation was copied.");
  const owner = ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(target.id));
  if ((owner?.id ?? null) !== expected.workspaceId) throw new Error("Target workspace grouping differs from source.");
}

export function installHandoff(ctx, getConfig, deps) {
  const host = createHost(ctx, deps);
  const runtime = new HandoffRuntime(host, getConfig);
  const disposers = [];
  disposers.push(ctx.on("agent/pre-step", (payload, next) => runtime.preStep(payload, next)));
  disposers.push(ctx.on("llm/stream", (options, next) => runtime.stream(options, next)));
  disposers.push(ctx.on("agent/assistant-stream", payload => runtime.settled(payload)));
  disposers.push(ctx.on("agent/turn-stopping", ({ agent }) => runtime.turnStopping(agent)));
  disposers.push(ctx.on("agent/status", ({ agent, status }) => { if (status === "idle") runtime.schedule(agent); }));
  disposers.push(ctx.on("agent/created", ({ agent }) => { runtime.schedule(agent); return undefined; }));
  disposers.push(ctx.on("settings/document-updated", () => { for (const agent of ctx.agents.list()) runtime.schedule(agent); }));
  for (const agent of ctx.agents.list()) runtime.schedule(agent);
  const register = (name, description, parameters, execute) => {
    const remove = ctx.tools.register(deps.defineTool({ name, description, parameters, output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] }, isConcurrencySafe: () => false, async execute(args, exec) {
      if (!exec.agent) throw new Error("Continuation tools require a session-bound agent.");
      try { return JSON.stringify(await execute(args, exec)); } catch (error) { return JSON.stringify({ ok: false, action: "blocked", error: error.message, recovery: runtime.status(exec.agent).recovery }); }
    } }));
    if (typeof remove === "function") disposers.push(remove);
  };
  register("continuation_status", "Inspect this session continuation counters, watermark, saved summary, blocked pending inputs, target id and recovery instructions. Counts are conservative host attempts, not the supplier balance.", {}, (_args, exec) => runtime.status(exec.agent));
  register("save_continuation_checkpoint", "Save a concise current task summary using continuation_status().watermark. Early checkpoints continue work; a checkpoint at rollover concludes the source and queues automatic independent continuation. In PTC fetch status and save sequentially in an administrative-only run_code program; do not mix other tools, filesystem or process work.", { summary: { type: "string", description: "Self-contained task summary, 1 to 24576 UTF-8 bytes." }, watermark: { type: "string", description: "Current work watermark from continuation_status or the checkpoint instruction." } }, (args, exec) => runtime.saveCheckpoint(exec.agent, args, exec));
  for (const name of ["continue_session", "xingchi_session_handoff"]) register(name, "Recover delivery of a valid saved continuation checkpoint into one stable independent session after source and background work become idle. Preserves old history. This queues delivery; inspect continuation_status for acceptance.", {}, (_args, exec) => runtime.requestContinuation(exec.agent, exec));
  ctx.effect(() => () => { runtime.dispose(); for (const dispose of disposers.reverse()) dispose?.(); }, "dsh-message-forward: continuation runtime");
  return runtime;
}
