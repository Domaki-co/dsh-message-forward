import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createHost, installHandoff } from "../lib/handoff-host.js";
import { digest, HandoffStore, EVENT, readState, workWatermark } from "../lib/handoff-store.js";

const selection = { provider: "provider", model: "model", reasoningEffort: "high" };
const presets = { safe: { sandbox: "workspace-write", approval: "ask" }, readonly: { sandbox: "read-only", approval: "never" } };
let userId = 0;
function agent(id, cwd = "/lexical/workspace", preset = "worker") {
  const session = { id, header: { cwd, origin: "user", isSeeded: false }, log: [], permissionPreset: "safe", sandbox: "workspace-write", approval: "ask", agentPreset: preset, append(type, data) { const record = { seq: this.log.length, type, data: structuredClone(data) }; this.log.push(record); return record; } };
  let model = { ...selection };
  return { id, session, status: "idle", whenIdle: async () => {}, runMaintenance: async task => task(new AbortController().signal), model: { current: () => model, select(value) { model = structuredClone(value); session.append("model/selection", value); } } };
}
async function fixture() {
  const source = agent("source"); const agents = new Map([[source.id, source]]); const calls = { create: [], prompt: [], selectedDefaults: 0, flushed: [], deliveries: 0 };
  const workspace = { id: "workspace-group", path: "/canonical/workspace", sessionIds: [source.id], async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); } };
  const receipts = new Set();
  const ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    sessions: { async flush(session) { calls.flushed.push(session.id); return true; } },
    llm: { async resolveCallConfig(value) { assert.deepEqual(value, selection); return value; } },
    shell: { sandboxMode: "read-only" }, sandboxPolicy: { overrideOf: session => session.sandbox }, approval: { overrideOf: session => session.approval, config: { policy: "never" } },
    permissionPresets: { current: session => session.permissionPreset, resolve: name => presets[name], set(session, name) { session.permissionPreset = name; session.sandbox = presets[name].sandbox; session.approval = presets[name].approval; } },
    agentPresets: { presetForSession: session => session.agentPreset }, workspaceRegistry: { list: () => [workspace] },
    waterfall: async () => [], logger: { warn() {} },
    sessionController: {
      async resolveAgent(id) { return { error: { code: "session/not-found" } }; },
      async create(request) { calls.create.push(structuredClone(request)); const target = agent(request.sessionId, request.cwd, request.agentPreset ?? "worker"); agents.set(target.id, target); return { sessionId: target.id }; },
      async selectModel() { calls.selectedDefaults++; },
      async prompt(request) { calls.prompt.push(structuredClone(request)); if (!receipts.has(request.requestId)) { receipts.add(request.requestId); calls.deliveries++; const target = agents.get(request.sessionId); target.session.append("agent/inbox/spliced", { inserted: [{ id: "rpc-" + ++userId, role: "user", source: { kind: "user", rpcId: request.requestId }, content: request.content }] }); } return { accepted: true }; },
    },
  };
  const deps = { isAgentLoopRequest: value => value.loop, createUserMessage: value => ({ id: "user-" + ++userId, role: "user", ...value }), setSandboxMode(session, value) { session.permissionPreset = "custom"; session.sandbox = value; }, setApprovalPolicy(session, value) { session.permissionPreset = "custom"; session.approval = value; }, defineTool: value => value, appendPluginRecord(session, type, data) { const record = { type, seq: session.log.length, time: Date.now(), data: structuredClone(data), ignorable: true }; session.log.push(record); return record.seq; } };
  const host = createHost(ctx, deps); const store = new HandoffStore(session => ctx.sessions.flush(session), (session, data) => host.record(session, data));
  await store.update(source.session, state => { state.phase = "frozen"; state.checkpoint = { summary: "Goal, evidence and unfinished work", watermark: workWatermark(source.session) }; });
  return { source, agents, ctx, deps, calls, workspace, host, store, target: () => [...agents.values()].find(value => value.id !== source.id) };
}

test("target is independent and inherits lexical cwd, workspace group, reasoning, permissions and agent preset", async () => {
  const f = await fixture(); await f.host.deliver(f.source, f.store);
  assert.equal(f.calls.create.length, 1); assert.equal(f.calls.prompt.length, 1); assert.equal(f.calls.selectedDefaults, 0);
  assert.equal(f.calls.create[0].cwd, f.source.session.header.cwd); assert.equal("workspaceId" in f.calls.create[0], false);
  const target = f.target(); assert.equal(target.session.header.parentSession, undefined); assert.equal(target.session.header.isSeeded, false);
  assert.deepEqual(target.model.current(), selection); assert.equal(target.session.agentPreset, "worker"); assert.equal(target.session.permissionPreset, "safe");
  assert.ok(f.workspace.sessionIds.includes(target.id)); assert.equal(readState(f.source.session).phase, "accepted");
  assert.match(f.calls.prompt[0].content[0].text, /Goal, evidence and unfinished work/); assert.equal(f.calls.prompt[0].mode, "queue");
  assert.ok(f.calls.flushed.indexOf(target.id) >= 0);
  await f.host.deliver(f.source, f.store); assert.equal(f.calls.prompt.length, 1); assert.equal(f.calls.create.length, 1);
});

test("target title mirrors the source title with an incrementing numeric suffix", async () => {
  for (const [sourceTitle, expected] of [["1-1+1", "1-1+1 (1)"], ["1-1+1 (1)", "1-1+1 (2)"], ["周报", "周报 (1)"]]) {
    const f = await fixture();
    f.source.session.append("session/title", { title: sourceTitle, messageSeqs: [], source: { kind: "provider", provider: "p", model: { provider: "provider", model: "model" } } });
    const renamed = [];
    f.ctx.get = name => name === "sessionTitle" ? { rename(session, title) { renamed.push([session.id, title, f.calls.prompt.length]); session.append("session/title", { title, messageSeqs: [], source: { kind: "user" } }); return { title }; } } : undefined;
    await f.host.deliver(f.source, f.store);
    assert.deepEqual(renamed, [[f.target().id, expected, 0]]);
    const titles = f.target().session.log.filter(event => event.type === "session/title");
    assert.equal(titles.length, 1); assert.equal(titles[0].data.title, expected); assert.equal(titles[0].data.source.kind, "user");
    assert.equal(f.source.session.log.filter(event => event.type === "session/title").length, 1);
  }
});

test("target title keeps the numeric suffix when the host truncates a long title", async () => {
  const f = await fixture(); const long = "长".repeat(40);
  f.source.session.append("session/title", { title: long, messageSeqs: [], source: { kind: "provider" } });
  const renamed = [];
  f.ctx.get = name => name === "sessionTitle" ? { rename(session, title) {
    let out = ""; let used = 0; for (const character of title) { const bytes = Buffer.byteLength(character, "utf8"); if (used + bytes > 120) break; out += character; used += bytes; }
    out = out.trimEnd(); renamed.push(out); session.append("session/title", { title: out, messageSeqs: [], source: { kind: "user" } }); return { title: out };
  } } : undefined;
  await f.host.deliver(f.source, f.store);
  assert.equal(renamed.at(-1), "长".repeat(38) + " (1)");
  assert.ok(Buffer.byteLength(renamed.at(-1), "utf8") <= 120);
});

test("missing or failing host title service never blocks target delivery", async () => {
  const absent = await fixture(); absent.source.session.append("session/title", { title: "1-1+1", messageSeqs: [], source: { kind: "provider" } });
  await absent.host.deliver(absent.source, absent.store); assert.equal(absent.calls.deliveries, 1);
  assert.equal(absent.target().session.log.some(event => event.type === "session/title"), false);
  const failing = await fixture(); failing.source.session.append("session/title", { title: "1-1+1", messageSeqs: [], source: { kind: "provider" } });
  failing.ctx.get = name => name === "sessionTitle" ? { rename() { throw new Error("session is not live in this store"); } } : undefined;
  await failing.host.deliver(failing.source, failing.store); assert.equal(failing.calls.deliveries, 1);
  assert.equal(readState(failing.source.session).phase, "accepted");
});

test("custom effective permission knobs copy without copying escalation state", async () => {
  const f = await fixture(); f.source.session.permissionPreset = "custom"; f.source.session.sandbox = "read-only"; f.source.session.approval = "ask"; f.source.session.oneShotGrant = "sensitive";
  await f.host.deliver(f.source, f.store); const target = f.target();
  assert.equal(target.session.permissionPreset, "custom"); assert.equal(target.session.sandbox, "read-only"); assert.equal(target.session.approval, "ask"); assert.equal(target.session.oneShotGrant, undefined);
});

test("auto permission policy blocks before creation", async () => {
  const f = await fixture(); f.source.session.permissionPreset = "auto";
  await assert.rejects(f.host.deliver(f.source, f.store), /cannot be inherited safely/); assert.equal(f.calls.create.length, 0); assert.equal(f.calls.prompt.length, 0);
});

test("failed preparation flush prevents create and prompt", async () => {
  const f = await fixture(); f.ctx.sessions.flush = async () => false;
  await assert.rejects(f.host.deliver(f.source, f.store), /durability unavailable/); assert.equal(f.calls.create.length, 0); assert.equal(f.calls.prompt.length, 0);
});

test("target flush failure prevents prompt and recovery reuses its identity", async () => {
  const f = await fixture(); const flush = f.ctx.sessions.flush; f.ctx.sessions.flush = async session => session.id === f.source.id;
  await assert.rejects(f.host.deliver(f.source, f.store), /durability unavailable/); assert.equal(f.calls.create.length, 1); assert.equal(f.calls.prompt.length, 0); const id = f.target().id;
  f.ctx.sessions.flush = flush; await f.host.deliver(f.source, f.store); assert.equal(f.target().id, id); assert.equal(f.calls.create.length, 1); assert.equal(f.calls.deliveries, 1);
});

test("lost prompt acknowledgement retries one persisted inbox receipt with same request id", async () => {
  const f = await fixture(); const prompt = f.ctx.sessionController.prompt; let first = true;
  f.ctx.sessionController.prompt = async request => { const result = await prompt(request); if (first) { first = false; throw new Error("connection lost after admission"); } return result; };
  await assert.rejects(f.host.deliver(f.source, f.store), /connection lost/); const frozen = readState(f.source.session).plan;
  await f.host.deliver(f.source, f.store); assert.equal(f.calls.create.length, 1); assert.equal(f.calls.prompt.length, 2); assert.equal(f.calls.deliveries, 1);
  assert.equal(f.calls.prompt[1].requestId, frozen.requestId); assert.equal(readState(f.source.session).phase, "accepted");
});

test("committed matching first user message recovers without reposting", async () => {
  const f = await fixture(); const prompt = f.ctx.sessionController.prompt; f.ctx.sessionController.prompt = async request => { await prompt(request); f.target().session.append("user/message", { id: "committed", source: { kind: "user", rpcId: request.requestId }, content: request.content }); throw new Error("ack lost"); };
  await assert.rejects(f.host.deliver(f.source, f.store), /ack lost/);
  await f.host.deliver(f.source, f.store); assert.equal(f.calls.prompt.length, 1); assert.equal(readState(f.source.session).phase, "accepted");
});

test("existing target with different first user or ownership blocks", async () => {
  const f = await fixture(); f.ctx.sessionController.prompt = async () => { throw new Error("offline"); };
  await assert.rejects(f.host.deliver(f.source, f.store), /offline/);
  f.target().session.append("user/message", { source: { kind: "user", rpcId: "other" }, content: [{ type: "text", text: "unrelated" }] });
  await assert.rejects(f.host.deliver(f.source, f.store), /first user message differs/);
  assert.equal(f.calls.prompt.length, 0);
});

test("host-substituted target id, wrong cwd and inherited history never receive a prompt", async () => {
  for (const mismatch of ["id", "cwd", "seeded"]) {
    const f = await fixture(); const create = f.ctx.sessionController.create; f.ctx.sessionController.create = async request => { const result = await create(request); if (mismatch === "id") return { sessionId: "different" }; if (mismatch === "cwd") f.target().session.header.cwd = "/different"; else f.target().session.header.isSeeded = true; return result; };
    await assert.rejects(f.host.deliver(f.source, f.store), /different target identity|expected blank/); assert.equal(f.calls.prompt.length, 0);
  }
});

test("background activity race leaves a created target unprompted", async () => {
  const f = await fixture(); f.ctx.waterfall = async () => [{ kind: "job", items: [{}] }];
  await assert.rejects(f.host.deliver(f.source, f.store), /Background work started/); assert.equal(f.calls.create.length, 1); assert.equal(f.calls.prompt.length, 0);
  f.ctx.waterfall = async () => []; await f.host.deliver(f.source, f.store); assert.equal(f.calls.create.length, 1); assert.equal(f.calls.deliveries, 1);
});

test("frozen source setting changes and new inputs prevent replay", async () => {
  const f = await fixture(); f.ctx.sessionController.prompt = async () => { throw new Error("offline"); };
  await assert.rejects(f.host.deliver(f.source, f.store), /offline/);
  f.source.model.select({ ...selection, reasoningEffort: "low" }); await assert.rejects(f.host.deliver(f.source, f.store), /changed after preparation/);
  f.source.model.select(selection); await f.store.update(f.source.session, state => { state.pendingMessages.push({ id: "pending", content: [] }); });
  await assert.rejects(f.host.deliver(f.source, f.store), /New source inputs/); assert.equal(readState(f.source.session).pendingMessages.length, 1);
});

test("thrown session-not-found is supported while other resolution errors block", async () => {
  const f = await fixture(); f.ctx.sessionController.resolveAgent = async () => { throw Object.assign(new Error("missing"), { code: "session/not-found" }); };
  await f.host.deliver(f.source, f.store); assert.equal(f.calls.deliveries, 1);
  const g = await fixture(); g.ctx.sessionController.resolveAgent = async () => { throw new Error("storage broken"); };
  await assert.rejects(g.host.deliver(g.source, g.store), /storage broken/); assert.equal(g.calls.create.length, 0);
});

test("last admission guard and source inheritance race prevent a prompt", async () => {
  const f = await fixture(); await assert.rejects(f.host.deliver(f.source, f.store, undefined, () => { throw new Error("paused live"); }), /paused live/);
  assert.equal(f.calls.prompt.length, 0);
  const g = await fixture(); const create = g.ctx.sessionController.create; g.ctx.sessionController.create = async request => { const result = await create(request); g.source.session.approval = "never"; return result; };
  await assert.rejects(g.host.deliver(g.source, g.store), /preset does not match|Source inheritance changed/); assert.equal(g.calls.prompt.length, 0);
});

for (const mode of ["auto", "remind"]) test(`settings/document-updated resumes ${mode} delivery without a source model request`, async () => {
  const f = await fixture(); const hooks = new Map(); const summary = "saved summary";
  await f.store.update(f.source.session, state => { state.manualRequested = mode === "remind"; state.checkpoint = { sourceSessionId: f.source.id, route: JSON.stringify([selection.provider, selection.model]), summary, sha256: digest(summary), watermark: workWatermark(f.source.session) }; });
  let selected = "off"; const config = () => ({ version: 1, rules: [{ ...selection, mode: selected, checkpointAt: 1, rolloverAt: 3, limit: 5 }] });
  f.ctx.on = (event, listener) => { hooks.set(event, listener); return () => {}; }; f.ctx.effect = callback => callback(); f.ctx.tools = { register: () => () => {} };
  const runtime = installHandoff(f.ctx, config, f.deps); await Promise.all([...runtime.jobs.values()]); assert.equal(f.calls.prompt.length, 0);
  selected = mode; await hooks.get("settings/document-updated")("dsh-message-forward", 3); await Promise.all([...runtime.jobs.values()]);
  assert.equal(f.calls.prompt.length, 1); assert.equal(f.calls.prompt[0].sessionId, f.target().id); assert.equal(readState(f.source.session).phase, "accepted");
  runtime.dispose();
});

test("continuation records are ignorable plugin records so the session stays loadable", async () => {
  const f = await fixture(); await f.host.deliver(f.source, f.store);
  assert.ok(EVENT.startsWith("plugin:"));
  const records = [...f.source.session.log, ...f.target().session.log].filter(event => event.type === EVENT);
  assert.ok(records.length >= 3);
  assert.ok(records.every(event => event.ignorable === true && typeof event.seq === "number" && typeof event.time === "number"));
  assert.ok(records.some(event => event.data.kind === "state") && records.some(event => event.data.kind === "target"));
});

test("plugin entry registers continuation tools with the desktop session-store export", async () => {
  const modules = {
    schemastery: "const schema = new Proxy({}, { get: () => () => schema }); export default schema;",
    "dsh-tools": "export const defineTool = tool => tool;",
    "dsh-llm": "export function createUserMessage() {} export function isAgentLoopRequest() {}",
    "dsh-sandbox-policy": "export function setSandboxMode() {}",
    "dsh-user-approval": "export function setApprovalPolicy() {}",
    "dsh-session": "export {};",
    "dsh-session-store": "export function appendPluginRecord() {}",
  };
  const hooks = registerHooks({ resolve(specifier, context, next) {
    const source = modules[specifier.replace(/^@deepseek-ai\//, "")];
    if (!source) return next(specifier, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
  } });
  try {
    const { apply } = await import("../lib/index.js");
    const names = [];
    let startup;
    const ctx = {
      inject(keys, install) { startup = install(ctx); },
      tools: { register(tool) { names.push(tool.name); } },
      agents: { list: () => [] }, on() {}, effect() {},
      logger: { warn: (message, reason) => assert.fail(reason) },
    };
    await apply(ctx);
    await startup;
    assert.deepEqual(names, ["continuation_status", "save_continuation_checkpoint", "continue_session", "xingchi_session_handoff"]);
  } finally {
    hooks.deregister();
  }
});

test("native registration installs public stream/pre-step hooks and retains legacy tool name", async () => {
  const f = await fixture(); const hooks = new Map(); const tools = []; let cleanup; f.source.session.log = [];
  f.ctx.on = (event, listener) => { hooks.set(event, listener); return () => hooks.delete(event); }; f.ctx.effect = callback => { cleanup = callback(); }; f.ctx.tools = { register: tool => { tools.push(tool); return () => {}; } };
  const runtime = installHandoff(f.ctx, () => ({ version: 1, rules: [] }), f.deps);
  assert.ok(hooks.has("settings/document-updated")); await hooks.get("settings/document-updated")("dsh-message-forward", 2);
  assert.ok(hooks.has("agent/pre-step")); assert.ok(hooks.has("llm/stream")); assert.equal(hooks.has("agent/request"), false);
  assert.deepEqual(tools.map(tool => tool.name), ["continuation_status", "save_continuation_checkpoint", "continue_session", "xingchi_session_handoff"]);
  assert.ok(tools.every(tool => tool.isConcurrencySafe() === false));
  await hooks.get("agent/created")({ agent: f.source }); await Promise.all([...runtime.jobs.values()]);
  cleanup(); assert.equal(hooks.size, 0);
});
