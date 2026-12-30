import assert from "node:assert/strict";
import { test } from "node:test";
import { HandoffRuntime } from "../lib/handoff-runtime.js";
import { ADMIN_SOURCE, EVENT, HandoffStore, readState, requestCount, workWatermark } from "../lib/handoff-store.js";

const choice = { provider: "provider", model: "model", reasoningEffort: "high" };
const rule = patch => ({ ...choice, mode: "auto", checkpointAt: 1, rolloverAt: 3, limit: 5, ...patch });
const configuration = value => ({ version: 1, rules: [value] });
let identity = 0;
function fixture(patch = {}) {
  const session = { id: "source", header: { cwd: "/work", origin: "user" }, log: [], append(type, data) { const event = { seq: this.log.length, type, data: structuredClone(data) }; this.log.push(event); return event; } };
  const agent = { id: session.id, session, status: "idle", model: { current: () => ({ ...choice }) }, whenIdle: async () => {}, runMaintenance: async task => task(new AbortController().signal), steer(message) { this.steered = message; } };
  const host = { flush: async () => true, record(session, data) { const event = { type: EVENT, seq: session.log.length, time: Date.now(), data: structuredClone(data), ignorable: true }; session.log.push(event); return event.seq; }, selection: current => current.model.current(), agent: id => id === agent.id ? agent : undefined, isAgentLoopRequest: options => options.loop === true, message: text => ({ id: "admin-" + ++identity, role: "user", source: { kind: ADMIN_SOURCE }, content: [{ type: "text", text }] }), notice(current, text) { current.session.append("user/message", this.message(text)); }, activity: async () => [], delivered: 0, logError(error) { this.error = error; }, async deliver(current, store) { this.delivered++; await store.update(current.session, value => { value.phase = "accepted"; value.targetSessionId = "target"; }); } };
  let config = configuration(rule(patch));
  const runtime = new HandoffRuntime(host, () => config);
  const options = { ...choice, sessionId: agent.id, loop: true };
  let actual = 0;
  const next = async function* () { actual++; yield { type: "finish" }; };
  const dispatch = async () => { for await (const chunk of runtime.stream(options, next)) void chunk; };
  const settle = (owner = runtime) => { const event = session.append("assistant/attempt", { turn: 1, step: 1, stream: [] }); owner.settled({ agent, frame: { type: "end", outcome: { kind: "committed", eventType: event.type, seq: event.seq } } }); return event; };
  return { session, agent, host, runtime, options, dispatch, settle, actual: () => actual, setConfig: value => { config = value; } };
}
const message = text => ({ id: "user-" + ++identity, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });
const drain = async runtime => { await Promise.all([...runtime.jobs.values()]); };

test("off, unknown and helper requests do not change the dispatch path", async () => {
  const f = fixture({ mode: "off" });
  await f.dispatch();
  assert.equal(f.actual(), 1); assert.equal(f.session.log.length, 0);
  f.setConfig({ version: 1, rules: [] }); await f.dispatch();
  f.setConfig(configuration(rule())); f.options.loop = false; await f.dispatch();
  assert.equal(f.actual(), 3); assert.equal(f.session.log.length, 0);
});

test("each retry reserves durably; reload and disabled intervals neither reset nor double-count", async () => {
  const f = fixture({ mode: "remind", checkpointAt: 10, rolloverAt: 12, limit: 20 });
  f.session.append("request/context", choice); f.settle();
  await f.dispatch(); f.settle(); await f.dispatch(); f.settle();
  assert.equal(requestCount(f.session, choice), 3);
  const reloaded = structuredClone(f.session.log);
  f.session.log = reloaded; const restarted = new HandoffRuntime(f.host, () => configuration(rule({ mode: "remind", checkpointAt: 10, rolloverAt: 12, limit: 20 })));
  for await (const value of restarted.stream(f.options, async function* () { yield {}; })) void value;
  f.settle(restarted); assert.equal(requestCount(f.session, choice), 4);
  f.setConfig(configuration(rule({ mode: "off" }))); await f.dispatch(); f.settle();
  assert.equal(requestCount(f.session, choice), 5);
});

test("a dispatch lost across crash never consumes a later off-mode settlement", async () => {
  const f = fixture({ mode: "remind", checkpointAt: 10, rolloverAt: 12, limit: 20 });
  await f.dispatch(); assert.equal(requestCount(f.session, choice), 1);
  const restarted = new HandoffRuntime(f.host, () => configuration(rule({ mode: "off" })));
  for await (const value of restarted.stream(f.options, async function* () { yield {}; })) void value;
  f.settle(restarted); assert.equal(requestCount(f.session, choice), 2);
  restarted.settled({ agent: f.agent, frame: { type: "end", outcome: { kind: "abandoned" } } });
  assert.equal(requestCount(f.session, choice), 2);
});

test("flush failure reserves conservatively and prevents the actual model dispatch", async () => {
  const f = fixture(); f.host.flush = async () => { throw new Error("disk full"); };
  await assert.rejects(f.dispatch(), /disk full/); assert.equal(f.actual(), 0); assert.equal(requestCount(f.session, choice), 1);
  f.host.flush = async () => false; await assert.rejects(f.dispatch(), /durability unavailable/); assert.equal(f.actual(), 0);
});

test("first dispatch at rollover runs once, the next is blocked before next()", async () => {
  const f = fixture({ checkpointAt: 1, rolloverAt: 2, limit: 4 });
  await f.dispatch(); f.settle(); await f.dispatch(); f.settle();
  await f.dispatch(); f.settle();
  assert.equal(f.actual(), 3);
  await assert.rejects(f.dispatch(), /blocked until a checkpoint is saved/);
  await drain(f.runtime); assert.equal(f.actual(), 3); assert.equal(f.host.delivered, 0);
  assert.match(readState(f.session).reason, /missing or stale/);
});

test("over-budget session allows one turn with a final instruction before blocking", async () => {
  const f = fixture({ checkpointAt: 1, rolloverAt: 2, limit: 4 });
  await f.dispatch(); f.settle(); await f.dispatch(); f.settle();
  const claimed = message("send after the rule turned auto");
  const allowed = await f.runtime.preStep({ agent: f.agent, messages: [claimed], modelSelection: choice }, async () => ({ kind: "enter", messages: [claimed] }));
  assert.equal(allowed.kind, "enter");
  assert.match(allowed.messages.at(-1).content[0].text, /Final continuation checkpoint required before rollover/);
  await f.dispatch(); f.settle();
  const blocked = await f.runtime.preStep({ agent: f.agent, messages: [message("second send")], modelSelection: choice }, async () => { throw new Error("must not delegate"); });
  assert.equal(blocked.kind, "reject");
  const state = readState(f.session);
  assert.match(state.reason, /missing or stale/);
  assert.ok(state.notices.includes("blocked:missing or stale checkpoint"));
  assert.deepEqual(state.pendingMessages.map(message => message.content[0].text), ["second send"]);
});

test("blocked notice reports the estimate and workable thresholds", async () => {
  const f = fixture({ checkpointAt: 1, rolloverAt: 2, limit: 4 });
  await f.dispatch(); f.settle(); await f.dispatch(); f.settle(); await f.dispatch(); f.settle();
  await assert.rejects(f.dispatch(), /rollover reached/);
  await drain(f.runtime);
  const texts = f.session.log.filter(event => event.type === "user/message").map(event => event.data.content[0].text);
  const text = texts.at(-1);
  assert.match(text, /Estimated requests: 3\./);
  assert.match(text, /Current limit\/checkpointAt\/rolloverAt: 4\/1\/2\./);
  assert.match(text, /Workable from here: checkpointAt 3, rolloverAt 5, limit 6\./);
  assert.match(text, /raise rolloverAt \(and limit, if the estimate already reaches it\)/);
});

test("remind mode notifies at both thresholds without blocking or delivering", async () => {
  const f = fixture({ mode: "remind", checkpointAt: 1, rolloverAt: 2, limit: 4 });
  for (let index = 0; index < 7; index++) { await f.dispatch(); f.settle(); }
  const texts = f.session.log.filter(event => event.type === "user/message").map(event => event.data.content[0].text);
  assert.ok(texts.some(text => /Continuation: approximately 1 host attempts; checkpointAt=1, rolloverAt=2/.test(text)));
  assert.equal(texts.filter(text => /Continuation reminder: configured rollover threshold reached/.test(text)).length, 2);
  assert.ok(texts.some(text => /\(7 host attempts, rolloverAt=2\)/.test(text)));
  const rollover = texts.filter(text => /Continuation reminder: configured rollover threshold reached/.test(text));
  assert.ok(rollover.every(text => /open a new session/i.test(text)));
  assert.ok(/when you are ready to continue/.test(rollover[0]));
  assert.ok(/reached the configured limit=4/.test(rollover[1]));
  assert.ok(texts.some(text => /approximately 1 host attempts[^]*open a new session/.test(text)));
  assert.equal(f.actual(), 7); assert.equal(f.host.delivered, 0); assert.equal(readState(f.session).phase, "running");
});

test("invalid live configuration preserves claimed messages and fails closed", async () => {
  const f = fixture(); f.setConfig(configuration(rule({ rolloverAt: 1 })));
  const claimed = message("do not lose this instruction");
  const decision = await f.runtime.preStep({ agent: f.agent, messages: [claimed], modelSelection: choice }, async () => ({ kind: "enter", messages: [claimed] }));
  assert.equal(decision.kind, "reject"); assert.deepEqual(readState(f.session).pendingMessages, [claimed]);
  await assert.rejects(f.dispatch(), /Invalid handoff configuration/); assert.equal(f.actual(), 0);
});

test("checkpoint injection respects another gate and predicts the claimed user watermark", async () => {
  const f = fixture(); await f.dispatch(); f.settle();
  const claimed = message("new task input");
  const payload = { agent: f.agent, messages: [claimed], modelSelection: choice };
  const rejected = await f.runtime.preStep(payload, async () => ({ kind: "reject" }));
  assert.equal(rejected.kind, "reject"); assert.equal(readState(f.session).summaryRequest, null);
  const accepted = await f.runtime.preStep(payload, async () => ({ kind: "enter", messages: [claimed] }));
  assert.equal(accepted.messages.length, 2);
  const requested = readState(f.session).summaryRequest.watermark;
  for (const item of accepted.messages) f.session.append("user/message", item);
  f.session.append("user/message", { id: "runtime-generated", source: { kind: "runtime-context" }, content: [{ type: "text", text: "assembled runtime facts" }] });
  f.session.append("developer/message", { turn: 1, step: 1, message: { source: { kind: "tool-registry" }, content: [] } });
  assert.equal(workWatermark(f.session), requested);
});

test("early checkpoint does not conclude or stop normal work; stale and oversize summaries reject", async () => {
  const f = fixture(); await f.dispatch(); f.settle();
  let concluded = 0; const exec = { concludeTurn() { concluded++; } };
  const saved = await f.runtime.saveCheckpoint(f.agent, { summary: "Goal; exact evidence; pending action", watermark: workWatermark(f.session) }, exec);
  assert.equal(saved.final, false); assert.equal(concluded, 0); assert.equal(f.runtime.jobs.size, 0);
  const ordinary = await f.runtime.preStep({ agent: f.agent, messages: [], modelSelection: choice }, async () => ({ kind: "enter", messages: [] }));
  assert.equal(ordinary.messages.length, 0); await f.runtime.turnStopping(f.agent); assert.equal(f.agent.steered, undefined);
  await f.dispatch(); f.settle(); assert.equal(f.actual(), 2);
  f.session.append("user/message", message("changed user objective"));
  assert.equal(f.runtime.checkpointValid(f.agent), false);
  await assert.rejects(f.runtime.saveCheckpoint(f.agent, { summary: "old", watermark: saved.watermark }, exec), /watermark is stale/);
  await assert.rejects(f.runtime.saveCheckpoint(f.agent, { summary: " ", watermark: "" }, exec), /summary must contain/);
  await assert.rejects(f.runtime.saveCheckpoint(f.agent, { summary: "x".repeat(24577), watermark: "" }, exec), /summary must contain/);
});

test("final checkpoint automatically waits for tool completion then delivers under maintenance", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  let idle; let maintained = false;
  f.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  f.agent.runMaintenance = async task => { maintained = true; return task(new AbortController().signal); };
  let concluded = 0;
  await f.runtime.saveCheckpoint(f.agent, { summary: "Current complete task state", watermark: workWatermark(f.session) }, { concludeTurn() { concluded++; } });
  await Promise.resolve(); assert.equal(concluded, 1); assert.equal(f.host.delivered, 0); assert.equal(maintained, false);
  await assert.rejects(f.dispatch(), /frozen/);
  idle(); await drain(f.runtime); assert.equal(maintained, true); assert.equal(f.host.delivered, 1); assert.equal(readState(f.session).phase, "accepted");
});

for (const kind of ["job", "subagent", "schedule"]) test(`active ${kind} prevents target delivery without cancellation`, async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.activity = async () => [{ kind, items: [{ id: "active" }] }];
  await f.runtime.saveCheckpoint(f.agent, { summary: "Task context", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime); assert.equal(f.host.delivered, 0); assert.match(readState(f.session).reason, /active background work/);
  f.host.activity = async () => []; f.runtime.schedule(f.agent); await drain(f.runtime); assert.equal(f.host.delivered, 1);
});

test("claimed inputs at rollover are retained once the grace dispatch is spent and can be restored with budget headroom", async () => {
  const f = fixture(); for (let i = 0; i < 4; i++) { await f.dispatch(); f.settle(); }
  await f.runtime.store.update(f.session, state => { state.checkpoint = { sourceSessionId: f.agent.id, route: JSON.stringify([choice.provider, choice.model]), summary: "old", sha256: "bad", watermark: workWatermark(f.session) }; });
  const claimed = message("new request arriving at rollover");
  const blocked = await f.runtime.preStep({ agent: f.agent, messages: [claimed], modelSelection: choice }, async () => { throw new Error("must not delegate"); });
  await drain(f.runtime); assert.equal(blocked.kind, "reject"); assert.deepEqual(readState(f.session).pendingMessages, [claimed]); assert.equal(f.host.delivered, 0);
  f.setConfig(configuration(rule({ rolloverAt: 4, limit: 6 })));
  const reopened = await f.runtime.preStep({ agent: f.agent, messages: [], modelSelection: choice }, async () => ({ kind: "enter", messages: [] }));
  assert.deepEqual(reopened.messages[0], claimed); assert.equal(readState(f.session).pendingMessages.length, 0);
});

test("remind never creates a target and transferred sources remain blocked even when disabled", async () => {
  const f = fixture({ mode: "remind" }); for (let i = 0; i < 5; i++) { await f.dispatch(); f.settle(); }
  f.runtime.schedule(f.agent); await drain(f.runtime); assert.equal(f.host.delivered, 0); assert.match(readState(f.session).lastNotice, /Remind mode/);
  await f.runtime.store.update(f.session, state => { state.phase = "accepted"; state.targetSessionId = "target"; });
  f.setConfig({ version: 1, rules: [] }); await assert.rejects(f.dispatch(), /transferred/);
});

test("transferred source notices point to the target instead of suggesting threshold changes", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime); assert.equal(readState(f.session).phase, "accepted");
  const before = f.session.log.filter(event => event.type === "user/message").length;
  const blocked = await f.runtime.preStep({ agent: f.agent, messages: [message("继续")], modelSelection: choice }, async () => { throw new Error("must not delegate"); });
  await drain(f.runtime);
  assert.equal(blocked.kind, "reject");
  const texts = f.session.log.filter(event => event.type === "user/message").slice(before).map(event => event.data.content[0].text);
  assert.match(texts[0], /本会话已自动接续到新会话 target/);
  assert.match(texts[0], /调高阈值或关闭规则都无法让本会话恢复/);
  assert.doesNotMatch(texts[0], /raise rolloverAt|resubmit the source input/);
  assert.match(texts.at(-1), /本会话已接续到新会话 target/);
  assert.match(texts.at(-1), /"继续"/);
  const recovery = f.runtime.status(f.agent).recovery;
  assert.match(recovery, /target/);
  assert.doesNotMatch(recovery, /raise rolloverAt|resubmit the source input/);
});

test("target preparation failures recover delivery without threshold advice", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.deliver = async (agent, store) => { await store.update(agent.session, value => { value.phase = "created"; value.targetSessionId = "target"; value.plan = { targetSessionId: "target" }; }); throw new Error("target delivery failed"); };
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime);
  assert.equal(readState(f.session).phase, "created");
  const text = readState(f.session).lastNotice;
  assert.match(text, /target delivery failed/);
  assert.match(text, /delivery\/persistence\/background failures/);
  assert.doesNotMatch(text, /raise rolloverAt|resubmit the source input/);
  assert.doesNotMatch(f.runtime.status(f.agent).recovery, /raise rolloverAt/);
});

test("frozen source waiting on background work gets delivery guidance without threshold advice", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.activity = async () => [{ kind: "job", items: [{}] }];
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime);
  assert.equal(readState(f.session).phase, "frozen");
  const text = readState(f.session).lastNotice;
  assert.match(text, /No threshold change is needed/);
  assert.doesNotMatch(text, /raise rolloverAt|resubmit the source input/);
  assert.match(f.runtime.status(f.agent).recovery, /No threshold change is needed/);
});

test("disabled mode pauses an already frozen delivery and settings resumption needs no source dispatch", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  let idle; f.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await Promise.resolve(); f.setConfig(configuration(rule({ mode: "off" }))); idle(); await drain(f.runtime);
  assert.equal(f.host.delivered, 0); assert.equal(f.actual(), 3);
  f.agent.whenIdle = async () => {}; f.setConfig(configuration(rule())); f.runtime.schedule(f.agent); await drain(f.runtime);
  assert.equal(f.host.delivered, 1); assert.equal(f.actual(), 3);
});

test("live settings change during target preparation is checked immediately before prompt", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.deliver = async (agent, store, signal, admit) => { f.setConfig(configuration(rule({ mode: "off" }))); admit(); f.host.delivered++; };
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime); assert.equal(f.host.delivered, 0); assert.match(readState(f.session).reason, /paused by current/);
});

test("explicit remind recovery persists its intent across runtime restart", async () => {
  const f = fixture({ mode: "remind" }); await f.dispatch(); f.settle();
  await f.runtime.saveCheckpoint(f.agent, { summary: "manual checkpoint", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  let idle; f.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  await f.runtime.requestContinuation(f.agent, { concludeTurn() {} }); await Promise.resolve();
  f.setConfig(configuration(rule({ mode: "off" }))); idle(); await drain(f.runtime);
  assert.equal(f.host.delivered, 0); assert.equal(readState(f.session).manualRequested, true);
  f.session.log = structuredClone(f.session.log); f.agent.whenIdle = async () => {};
  const restarted = new HandoffRuntime(f.host, () => configuration(rule({ mode: "remind" }))); restarted.schedule(f.agent);
  await drain(restarted); assert.equal(f.host.delivered, 1); assert.equal(readState(f.session).manualRequested, true);
});

test("unplanned frozen state with fresh input reopens only after explicit budget headroom", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.activity = async () => [{ kind: "job", items: [{}] }];
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime); const fresh = message("new input");
  await f.runtime.preStep({ agent: f.agent, messages: [fresh], modelSelection: choice }, async () => ({ kind: "enter", messages: [fresh] })); await drain(f.runtime);
  assert.equal(f.runtime.checkpointValid(f.agent), false); assert.equal(readState(f.session).phase, "frozen");
  assert.ok(f.session.log.some(event => event.type === "user/message" && JSON.stringify(event.data).includes("Retained source inputs")));
  f.setConfig(configuration(rule({ rolloverAt: 4, limit: 6 })));
  const result = await f.runtime.preStep({ agent: f.agent, messages: [], modelSelection: choice }, async () => ({ kind: "enter", messages: [] }));
  assert.equal(result.kind, "enter"); assert.deepEqual(result.messages[0], fresh); assert.equal(readState(f.session).phase, "running");
});

test("switching to an unconfigured model releases an unplanned frozen source with retained input", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.activity = async () => [{ kind: "job", items: [{}] }];
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime); const fresh = message("new input");
  await f.runtime.preStep({ agent: f.agent, messages: [fresh], modelSelection: choice }, async () => ({ kind: "enter", messages: [fresh] })); await drain(f.runtime);
  assert.equal(readState(f.session).phase, "frozen");
  const other = { provider: "other", model: "other", reasoningEffort: "high" };
  f.agent.model = { current: () => other };
  const result = await f.runtime.preStep({ agent: f.agent, messages: [fresh], modelSelection: other }, async () => ({ kind: "enter", messages: [fresh] }));
  assert.equal(result.kind, "enter"); assert.deepEqual(result.messages[0], fresh);
  assert.equal(readState(f.session).phase, "running"); assert.equal(readState(f.session).pendingMessages.length, 0);
  f.options.provider = "other"; f.options.model = "other"; await f.dispatch();
  assert.equal(f.actual(), 4); assert.equal(f.host.delivered, 0);
});

test("switching to a configured non-auto route releases the foreign frozen state on dispatch", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.activity = async () => [{ kind: "job", items: [{}] }];
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime);
  const other = { provider: "other", model: "other", reasoningEffort: "high" };
  f.setConfig({ version: 1, rules: [rule(), rule({ ...other, mode: "off" })] });
  f.agent.model = { current: () => other };
  f.options.provider = "other"; f.options.model = "other"; await f.dispatch();
  assert.equal(f.actual(), 4); assert.equal(f.host.delivered, 0); assert.notEqual(readState(f.session).phase, "frozen");
});

test("switching to an unconfigured model releases a frozen source without pending input", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  f.host.activity = async () => [{ kind: "job", items: [{}] }];
  await f.runtime.saveCheckpoint(f.agent, { summary: "final", watermark: workWatermark(f.session) }, { concludeTurn() {} });
  await drain(f.runtime);
  const other = { provider: "other", model: "other", reasoningEffort: "high" };
  f.agent.model = { current: () => other };
  const result = await f.runtime.preStep({ agent: f.agent, messages: [], modelSelection: other }, async () => ({ kind: "enter", messages: [] }));
  assert.equal(result.kind, "enter"); assert.notEqual(readState(f.session).phase, "frozen");
  f.options.provider = "other"; f.options.model = "other"; await f.dispatch();
  assert.equal(f.actual(), 4); assert.equal(f.host.delivered, 0);
});

test("route counters are independent and subagent requests remain untouched", async () => {
  const f = fixture({ mode: "remind", checkpointAt: 10, rolloverAt: 12, limit: 20 });
  const store = new HandoffStore(f.host.flush, (session, data) => f.host.record(session, data)); await store.reserve(f.session, choice);
  await store.reserve(f.session, { provider: "other", model: "other" });
  assert.equal(requestCount(f.session, choice), 1); assert.equal(requestCount(f.session, { provider: "other", model: "other" }), 1);
  f.session.header.origin = "subagent"; await f.dispatch(); assert.equal(f.actual(), 1); assert.equal(requestCount(f.session, choice), 1);
});
function ptcWrapper(f, code = "return await tools.continuation_status({})", parent) {
  const id = parent?.subCallId ?? "ptc-root-" + ++identity;
  if (!parent) {
    f.session.append("assistant/message", { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "tool-call", id, name: "run_code", arguments: { code, description: "Checkpoint administration" } }] } });
    f.session.append("tool/call", { turn: 1, step: 1, callId: id, name: "run_code", arguments: { code, description: "Checkpoint administration" } });
  }
  return {
    start(name, args = {}) { const data = { rootCallId: parent?.rootCallId ?? id, parentCallId: id, subCallId: id + ":ptc:" + ++identity, name, arguments: args }; f.session.append("tool/ptc-dispatch-start", data); return data; },
    finish(data, isError = false) { f.session.append("tool/ptc-dispatch", { ...data, isError, content: [{ type: "text", text: "Result" }], meta: {} }); },
    end(isError = false) { f.session.append("tool/result", { turn: 1, step: 1, message: { role: "tool", source: { kind: "tool", callId: id }, isError, content: [{ type: "text", text: "Program output" }] } }); },
  };
}

for (const separate of [false, true]) test("PTC " + (separate ? "separate status and save wrappers" : "one status-save wrapper") + " remain fresh through wrapper results and deliver after idle", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  let idle; f.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  let wrapper = ptcWrapper(f); const statusCall = wrapper.start("continuation_status");
  const status = f.runtime.status(f.agent); wrapper.finish(statusCall);
  if (separate) { wrapper.end(); wrapper = ptcWrapper(f, "return await tools.save_continuation_checkpoint({})"); }
  const saveCall = wrapper.start("save_continuation_checkpoint", { watermark: status.watermark, summary: "All current task state" });
  await f.runtime.saveCheckpoint(f.agent, { watermark: status.watermark, summary: "All current task state" }, { concludeTurn() {} });
  wrapper.finish(saveCall); wrapper.end();
  assert.equal(f.runtime.checkpointValid(f.agent), true); assert.equal(f.host.delivered, 0);
  await Promise.resolve(); idle(); await drain(f.runtime); assert.equal(f.host.delivered, 1);
});

test("injected checkpoint watermark works in an administrative PTC save wrapper", async () => {
  const f = fixture(); await f.dispatch(); f.settle();
  const decision = await f.runtime.preStep({ agent: f.agent, messages: [], modelSelection: choice }, async () => ({ kind: "enter", messages: [] }));
  const watermark = readState(f.session).summaryRequest.watermark;
  for (const item of decision.messages) f.session.append("user/message", item);
  const wrapper = ptcWrapper(f, "return await tools.save_continuation_checkpoint({})");
  const saveCall = wrapper.start("save_continuation_checkpoint");
  await f.runtime.saveCheckpoint(f.agent, { watermark, summary: "Current task" }, { concludeTurn() {} });
  wrapper.finish(saveCall); wrapper.end(); assert.equal(f.runtime.checkpointValid(f.agent), true);
});

for (const name of ["bash", "write", "run_code"]) test("PTC " + name + " work after save invalidates freshness before delivery", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  let idle; f.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  const wrapper = ptcWrapper(f); const statusCall = wrapper.start("continuation_status");
  const watermark = f.runtime.status(f.agent).watermark; wrapper.finish(statusCall);
  const saveCall = wrapper.start("save_continuation_checkpoint");
  await f.runtime.saveCheckpoint(f.agent, { watermark, summary: "Current task" }, { concludeTurn() {} }); wrapper.finish(saveCall);
  const work = wrapper.start(name, { command: "new work" });
  if (name === "run_code") { const nested = ptcWrapper(f, "", work); const nestedWork = nested.start("write", { path: "/work/result" }); nested.finish(nestedWork); }
  assert.equal(f.runtime.checkpointValid(f.agent), false, "ongoing PTC work invalidates immediately");
  wrapper.finish(work); wrapper.end(); await Promise.resolve(); idle(); await drain(f.runtime);
  assert.equal(f.host.delivered, 0); assert.match(readState(f.session).reason, /stale checkpoint/);
});

test("PTC non-administrative receipt already ongoing at status cannot be checkpointed", async () => {
  const f = fixture(); const wrapper = ptcWrapper(f);
  wrapper.start("bash", { command: "work still running" }); const statusCall = wrapper.start("continuation_status");
  const watermark = f.runtime.status(f.agent).watermark; wrapper.finish(statusCall); wrapper.start("save_continuation_checkpoint");
  await assert.rejects(f.runtime.saveCheckpoint(f.agent, { watermark, summary: "Cannot summarize unfinished work" }, { concludeTurn() {} }), /pending|ongoing|incomplete/i);
});

test("fresh pending user input blocks PTC checkpoint delivery", async () => {
  const f = fixture(); for (let i = 0; i < 3; i++) { await f.dispatch(); f.settle(); }
  let idle; f.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  const wrapper = ptcWrapper(f); const statusCall = wrapper.start("continuation_status");
  const watermark = f.runtime.status(f.agent).watermark; wrapper.finish(statusCall);
  const saveCall = wrapper.start("save_continuation_checkpoint");
  await f.runtime.saveCheckpoint(f.agent, { watermark, summary: "Before new input" }, { concludeTurn() {} }); wrapper.finish(saveCall); wrapper.end();
  const fresh = message("new objective while source freezes");
  await f.runtime.preStep({ agent: f.agent, messages: [fresh], modelSelection: choice }, async () => ({ kind: "enter", messages: [fresh] }));
  await Promise.resolve(); idle(); await drain(f.runtime); assert.equal(f.host.delivered, 0); assert.deepEqual(readState(f.session).pendingMessages, [fresh]);
});


test("direct native checkpoint call and result remain fresh", async () => {
  const f = fixture(); const id = "direct-save"; const watermark = workWatermark(f.session);
  f.session.append("assistant/message", { message: { content: [{ type: "tool-call", id, name: "save_continuation_checkpoint", arguments: {} }] } });
  f.session.append("tool/call", { callId: id, name: "save_continuation_checkpoint", arguments: {} });
  await f.runtime.saveCheckpoint(f.agent, { watermark, summary: "Direct native summary" }, { concludeTurn() {} });
  f.session.append("tool/result", { message: { source: { callId: id }, content: [{ type: "text", text: "saved" }], isError: false } });
  assert.equal(f.runtime.checkpointValid(f.agent), true);
});

test("nested purely administrative PTC dispatches preserve checkpoint freshness", async () => {
  const f = fixture(); const outer = ptcWrapper(f); const nestedCall = outer.start("run_code");
  const nested = ptcWrapper(f, "", nestedCall); const statusCall = nested.start("continuation_status");
  const watermark = f.runtime.status(f.agent).watermark; nested.finish(statusCall);
  const saveCall = nested.start("save_continuation_checkpoint");
  await f.runtime.saveCheckpoint(f.agent, { watermark, summary: "Nested administrative summary" }, { concludeTurn() {} });
  nested.finish(saveCall); outer.finish(nestedCall); outer.end(); assert.equal(f.runtime.checkpointValid(f.agent), true);
});

for (const scenario of ["no administrative receipts", "mismatched root", "failed wrapper"]) test("unverified PTC envelope blocks freshness: " + scenario, async () => {
  const f = fixture(); const watermark = workWatermark(f.session); const wrapper = ptcWrapper(f);
  if (scenario !== "no administrative receipts") {
    const call = wrapper.start("continuation_status");
    if (scenario === "mismatched root") call.rootCallId = "different-root";
    wrapper.finish(call);
  }
  wrapper.end(scenario === "failed wrapper"); assert.notEqual(workWatermark(f.session), watermark);
});

test("an unexecuted historical assistant tool intent is not falsely treated as ongoing", async () => {
  const f = fixture(); f.session.append("assistant/message", { message: { content: [{ type: "tool-call", id: "unexecuted", name: "bash", arguments: {} }] } });
  const wrapper = ptcWrapper(f); const statusCall = wrapper.start("continuation_status");
  const status = f.runtime.status(f.agent); assert.deepEqual(status.pendingToolCalls, []); wrapper.finish(statusCall);
  const saveCall = wrapper.start("save_continuation_checkpoint");
  await f.runtime.saveCheckpoint(f.agent, { watermark: status.watermark, summary: "History includes an unexecuted tool intent" }, { concludeTurn() {} });
  wrapper.finish(saveCall); wrapper.end(); assert.equal(f.runtime.checkpointValid(f.agent), true);
});
