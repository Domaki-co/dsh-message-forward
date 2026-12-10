import { createHash } from "node:crypto";
import { ruleKey } from "./handoff-rules.js";

export const EVENT = "plugin:dsh-message-forward/continuation";
export const ADMIN_SOURCE = "dsh-message-forward-continuation";
const ADMIN_TOOLS = new Set(["save_continuation_checkpoint", "continuation_status", "continue_session", "xingchi_session_handoff"]);
const clone = value => structuredClone(value);
export const digest = value => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
export const eventsOf = session => Array.from(session.log ?? []);
export const isAdminMessage = message => [ADMIN_SOURCE, "runtime-context", "tool-registry"].includes(message?.source?.kind);

function callsOf(message) {
  return [...(message?.toolCalls ?? []), ...(message?.content ?? []).filter(block => ["tool-call", "tool_call", "tool-use", "tool_use"].includes(block.type))];
}
export function workSnapshot(session, additionalMessages = []) {
  const events = eventsOf(session);
  const calls = new Map();
  const register = (id, name, parent, root) => {
    if (typeof id !== "string" || !id) return;
    const call = calls.get(id) ?? { id, name, parent, root, children: new Set() };
    if (call.name !== name || call.parent !== parent || call.root !== root) call.invalid = true;
    calls.set(id, call);
    return call;
  };
  for (const { type, data } of events) {
    if (type === "assistant/message") {
      for (const call of callsOf(data.message)) register(call.id ?? call.callId, call.name ?? call.function?.name);
    } else if (type === "tool/call") {
      const call = register(data.callId, data.name);
      if (call) call.started = true;
    } else if (type === "tool/ptc-dispatch-start" || type === "tool/ptc-dispatch") {
      const call = register(data.subCallId, data.name, data.parentCallId, data.rootCallId);
      if (call) call.started = true;
      if (call && type === "tool/ptc-dispatch") { call.settled = true; call.failed = data.isError === true; }
    } else if (type === "tool/result") {
      const call = calls.get(data.message?.source?.callId ?? data.message?.callId);
      if (call) { call.settled = true; call.failed = data.message?.isError === true; }
    }
  }
  for (const call of calls.values()) if (call.parent) calls.get(call.parent)?.children.add(call.id);
  const validParent = call => {
    if (!call.parent) return true;
    const seen = new Set([call.id]);
    let parent = calls.get(call.parent);
    while (parent && !seen.has(parent.id) && parent.name === "run_code" && !parent.invalid) {
      if (!parent.parent) return parent.id === call.root;
      seen.add(parent.id); parent = calls.get(parent.parent);
    }
    return false;
  };
  const administrative = (id, ancestors = new Set()) => {
    const call = calls.get(id);
    if (!call || call.invalid || !validParent(call) || ancestors.has(id)) return false;
    if (ADMIN_TOOLS.has(call.name)) return true;
    if (call.name !== "run_code" || call.failed || !call.children.size) return false;
    const next = new Set([...ancestors, id]);
    return [...call.children].every(child => administrative(child, next));
  };
  const work = [];
  for (const { type, data } of events) {
    if (type === "user/message" || type === "developer/message") {
      const message = type === "user/message" ? data : data.message;
      if (!isAdminMessage(message)) work.push([type, data]);
    } else if (type === "assistant/message") {
      const blocks = callsOf(data.message);
      if (!blocks.length || blocks.some(call => !administrative(call.id ?? call.callId))) work.push([type, data]);
    } else if (type === "tool/call") {
      if (!administrative(data.callId)) work.push([type, data]);
    } else if (type === "tool/result") {
      if (!administrative(data.message?.source?.callId ?? data.message?.callId)) work.push([type, data]);
    } else if (type === "tool/ptc-dispatch-start" || type === "tool/ptc-dispatch") {
      if (!administrative(data.subCallId)) work.push([type, data]);
    } else if (["model/selection", "sandbox/mode", "approval/policy", "permission/preset", "agent-preset/selection"].includes(type)) {
      work.push([type, data]);
    }
  }
  for (const message of additionalMessages) if (!isAdminMessage(message)) work.push(["user/message", message]);
  return { watermark: digest(work), pendingToolCalls: [...calls.values()].filter(call => call.started && !call.settled && !administrative(call.id)).map(call => call.id) };
}
export const workWatermark = (session, additionalMessages = []) => workSnapshot(session, additionalMessages).watermark;

export function readState(session) {
  const saved = eventsOf(session).filter(event => event.type === EVENT && event.data.kind === "state").at(-1);
  return saved ? clone(saved.data.value) : { version: 1, phase: "running", checkpoint: null, pendingMessages: [], notices: [], summaryRequest: null };
}

function historicalCount(session, selection, before = Infinity) {
  let route;
  let count = 0;
  for (const event of eventsOf(session)) {
    if (event.seq >= before) break;
    if (event.type === "request/context") route = event.data;
    if (event.type === "request/header") route = event.data.header?.config ?? route;
    if (!["assistant/message", "assistant/attempt"].includes(event.type)) continue;
    const actual = event.data.message?.source?.provider ? event.data.message.source : route;
    if (!actual || ruleKey(actual) === ruleKey(selection)) count++;
  }
  return count;
}

export function requestCount(session, selection) {
  const key = ruleKey(selection);
  const records = eventsOf(session).filter(event => event.type === EVENT && event.data.route === key);
  const baseline = records.find(event => event.data.kind === "baseline");
  if (!baseline) return historicalCount(session, selection);
  let count = baseline.data.count + records.filter(event => event.seq > baseline.seq && event.data.kind === "dispatch").length;
  const linked = new Set(records.filter(event => event.data.kind === "settlement").map(event => event.data.seq));
  let route;
  for (const event of eventsOf(session)) {
    if (event.type === "request/context") route = event.data;
    if (event.type === "request/header") route = event.data.header?.config ?? route;
    if (event.seq <= baseline.seq || linked.has(event.seq)) continue;
    if (["assistant/message", "assistant/attempt"].includes(event.type)) {
      const actual = event.data.message?.source?.provider ? event.data.message.source : route;
      if (!actual || ruleKey(actual) === key) count++;
    }
  }
  return count;
}

export class HandoffStore {
  constructor(flush, record) {
    if (typeof record !== "function") throw new TypeError("HandoffStore requires a plugin record writer");
    this.flush = flush; this.record = record; this.tails = new Map();
  }
  async exclusive(session, task) {
    const previous = this.tails.get(session.id) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    this.tails.set(session.id, current);
    try { return await current; } finally { if (this.tails.get(session.id) === current) this.tails.delete(session.id); }
  }
  async durable(session) {
    if (await this.flush(session) !== true) throw new Error("Continuation durability unavailable; delivery state may be partial. Restore persistence, inspect continuation_status, and retry with the same stable identities.");
  }
  async update(session, change) {
    return this.exclusive(session, async () => {
      const state = readState(session);
      await change(state);
      this.record(session, { kind: "state", value: state });
      await this.durable(session);
      return state;
    });
  }
  async reserve(session, selection, maximum = Infinity) {
    return this.exclusive(session, async () => {
      const count = requestCount(session, selection);
      if (count >= maximum) throw new Error("Continuation request budget reached; save a current checkpoint within the configured budget before continuing.");
      const key = ruleKey(selection);
      if (!eventsOf(session).some(event => event.type === EVENT && event.data.route === key && event.data.kind === "baseline")) {
        this.record(session, { kind: "baseline", route: key, count });
      }
      this.record(session, { kind: "dispatch", route: key, number: count + 1 });
      await this.durable(session);
      return count + 1;
    });
  }
}
