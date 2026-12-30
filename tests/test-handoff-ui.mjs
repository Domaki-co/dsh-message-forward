// Full browser bundle + real React, with the native Settings document protocol mocked.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const require = createRequire(import.meta.url);
let JSDOM;
try { ({ JSDOM } = await import("jsdom")); require.resolve("react-dom/client"); }
catch { console.log("SKIP  test-handoff-ui.mjs  (jsdom / react / react-dom 未安装)"); process.exit(0); }
const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { pretendToBeVisual: true, url: "http://localhost/" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true });
try { globalThis.navigator = dom.window.navigator; } catch { /* Node exposes a read-only navigator. */ }
const React = require("react");
const { createRoot } = require("react-dom/client");
const act = React.act || require("react-dom/test-utils").act;
const source = fs.readFileSync(path.join(root, "lib/client.js"), "utf8");
const clone = value => JSON.parse(JSON.stringify(value));
const preset = { provider: "magpie-responses", model: "xingchi/gpt-6.1-sol", mode: "off", limit: 100, checkpointAt: 80, rolloverAt: 85 };
const config = rules => ({ version: 1, rules });
const literal = value => ({ type: "const", value });
const schema = { type: "object", dict: { continuation: { type: "object", dict: {
  version: literal(1), rules: { type: "array", inner: { type: "object", dict: {
    provider: { type: "string", required: true }, model: { type: "string", required: true },
    mode: { type: "union", list: ["off", "remind", "auto"].map(literal) },
    limit: { type: "number", min: 1, step: 1 }, checkpointAt: { type: "number", min: 1, step: 1 }, rolloverAt: { type: "number", min: 1, step: 1 },
  } } },
} } } };
const envelope = { uid: 1, refs: {
  1: { type: "object", uid: 1, dict: { continuation: 2 } },
  2: { type: "object", uid: 2, meta: { volatile: true }, dict: { version: 3, rules: 4 } },
  3: { type: "const", uid: 3, value: 1 },
  4: { type: "array", uid: 4, inner: 5 },
  5: { type: "object", uid: 5, dict: { provider: 6, model: 7, mode: 8, limit: 9, checkpointAt: 10, rolloverAt: 11 } },
  6: { type: "string", uid: 6 }, 7: { type: "string", uid: 7 },
  8: { type: "union", uid: 8, list: [12, 13, 14] },
  9: { type: "number", uid: 9 }, 10: { type: "number", uid: 10 }, 11: { type: "number", uid: 11 },
  12: { type: "const", uid: 12, value: "off" }, 13: { type: "const", uid: 13, value: "remind" }, 14: { type: "const", uid: 14, value: "auto" },
} };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
let passed = 0;
function check(label, condition) { assert.ok(condition, label); passed++; console.log("  ok   " + label); }
function equal(label, actual, expected) { assert.deepEqual(actual, expected, label); passed++; console.log("  ok   " + label); }
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const body = () => document.body.textContent;
const flush = () => act(async () => { await Promise.resolve(); });
async function click(selector) { const node = typeof selector === "string" ? $(selector) : selector; assert.ok(node, "Click target exists"); await act(async () => { node.click(); }); }
async function input(index, name, value) {
  const node = $('[data-handoff-row="' + index + '"] [data-handoff-field="' + name + '"]');
  assert.ok(node, "Input exists: " + name);
  await act(async () => {
    const prototype = node.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(node, String(value));
    node.dispatchEvent(new dom.window.Event(node.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
const value = (index, name) => $('[data-handoff-row="' + index + '"] [data-handoff-field="' + name + '"]')?.value;
const buttonText = text => $$("button").find(node => node.textContent === text);
async function pick(index, value) {
  const node = $('[data-handoff-pick="' + index + '"]');
  assert.ok(node, "Picker exists");
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set.call(node, value);
    node.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

async function mount(options = {}) {
  document.body.innerHTML = '<div id="header"></div><div id="overlay"></div>';
  const listeners = new Map(), effects = [], slots = [];
  let dicts;
  const model = {
    writable: true, hasDocument: true, describes: 0, mutations: [],
    view: { ns: "profile/custom-forward-entry", schema, revision: 7, value: { continuation: config([clone(preset)]) }, user: {} },
    ...options,
  };
  const on = (name, fn) => { const set = listeners.get(name) || new Set(); listeners.set(name, set); set.add(fn); return () => set.delete(fn); };
  model.emit = (name, ...args) => { for (const fn of listeners.get(name) || []) fn(...args); };
  model.listenerCount = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
  model.succeed = (ns, operations, expectedRevision) => {
    assert.equal(ns, model.view.ns, "Native namespace comes from the unique schema match");
    assert.equal(expectedRevision, model.view.revision, "Mutation uses the loaded document revision");
    assert.equal(operations.length, 1);
    assert.equal(operations[0].op, "set");
    assert.deepEqual(operations[0].path, ["continuation"]);
    model.view = { ...model.view, revision: model.view.revision + 1, value: { ...model.view.value, continuation: clone(operations[0].value) } };
    return clone(model.view);
  };
  const catalogReply = () => {
    model.catalogs = (model.catalogs || 0) + 1;
    if (model.catalogError) throw new Error("catalog");
    return { ok: true, value: model.catalog || { default: { provider: "magpie-responses", model: "xingchi/gpt-6.1-sol" }, routableProviders: ["magpie-responses"], groups: [{ id: "magpie-responses", name: "Magpie", models: [{ id: "xingchi/gpt-6.1-sol", name: "xingchi gpt-6.1-sol" }, { id: "ciallo/gpt-6-astra", name: "ciallo gpt-6-astra" }] }, { id: "my", name: "my", models: [{ id: "cn:deepseek-v4.1-flash", name: "cn:deepseek-v4.1-flash" }] }], failures: [] } };
  };
  const ctx = {
    effect: fn => { const off = fn(); effects.push(off); return off; }, inject: () => {}, on,
    get: name => {
      model.remoteKeys = model.remoteKeys || [];
      model.remoteKeys.push(name);
      if (name === "locale") return ctx.locale;
      if (model.noRemote) return undefined;
      if (name === "remote") return remote;
      // 0.4.0 起 Cordis 关联服务键名是 remote:<ns>；dotOnly 模拟只认旧写法的 0.2/0.3 宿主。
      const ns = name.startsWith("remote:") || name.startsWith("remote.") ? name.slice(7) : null;
      if (!ns) return undefined;
      if (model.dotOnly && name.startsWith("remote:")) return undefined;
      return remote[ns];
    },
    locale: { register: (ns, dictionaries) => { dicts = dictionaries; return () => {}; }, bind: () => (key, vars = {}) => {
      let text = dicts[model.lang || "en"][key] || key;
      for (const [name, replacement] of Object.entries(vars)) text = text.split("{" + name + "}").join(String(replacement));
      return text;
    } },
    slots: { inject: (parent, fn) => slots.push(fn()), register: (opts, component) => ({ opts, component }) },
    remote: { $on: on, models: { catalog: async () => { model.modelsCalls = (model.modelsCalls || 0) + 1; return catalogReply(); } }, session: {
      modelCatalog: async () => { model.sessionCalls = (model.sessionCalls || 0) + 1; return catalogReply(); },
    }, settings: {
      describe: async () => {
        model.describes++;
        if (model.describe) return { ok: true, value: await model.describe() };
        return { ok: true, value: { writable: model.writable, hasDocument: model.hasDocument, namespaces: model.namespaces || [{ ns: "unrelated-plugin", schema: { type: "object", dict: { continuation: { type: "string" } } }, revision: 0 }, clone(model.view)] } };
      },
      mutate: async (...args) => { model.mutations.push(clone(args)); const reply = await (model.mutate ? model.mutate(...args) : model.succeed(...args)); return reply && typeof reply.ok === "boolean" ? reply : { ok: true, value: reply }; },
    } },
  };
  const remote = ctx.remote;
  if (model.noSettings) delete remote.settings;
  if (model.noSession) delete remote.session;
  // 0.3.0 起的宿主只挂 remote.models.catalog；legacy 模拟 0.2.x 的 remote.session.modelCatalog
  if (model.legacy) delete remote.models;
  else if (remote.session && !model.both) delete remote.session.modelCatalog;
  if (model.noCatalog) delete remote.models;
  Object.defineProperty(ctx, "remote", { get() { throw Error('cannot get property "remote" without inject'); } });
  let definition;
  dom.window.__ModuleLoader__ = { load: def => { definition = def; } };
  new Function("window", "document", "MutationObserver", source)(dom.window, document, dom.window.MutationObserver);
  const api = definition.factory(require);
  check("Module evaluation has no DOM side effects", document.head.children.length === 0);
  api.apply(ctx);
  const header = slots.find(slot => slot.opts.name === "conversation.session.header.utilities").component;
  const overlay = slots.find(slot => slot.opts.name === "conversation.input.overlay").component;
  class HeaderBoundary extends React.Component {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    componentDidCatch(error) { model.headerError = error; }
    render() { return this.state.failed ? null : this.props.children; }
  }
  const roots = [createRoot($("#header")), createRoot($("#overlay"))];
  model.renderHeader = async (visible = true) => {
    await act(async () => { roots[0].render(visible ? React.createElement(HeaderBoundary, null, React.createElement(header, { sessionId: "test-session" })) : null); });
  };
  await model.renderHeader();
  await act(async () => { roots[1].render(React.createElement(overlay, { sessionId: "test-session" })); });
  equal("No eager Settings request before opening", model.describes, 0);
  await click("[data-handoff-open]");
  check("Guarded Settings lookup keeps header slot and modal mounted", !model.headerError && $("[data-handoff-open]") && $("[role=dialog]"));
  model.close = async () => {
    await act(async () => { roots.forEach(reactRoot => reactRoot.unmount()); effects.reverse().forEach(off => off?.()); });
    check("Settings event subscriptions are disposed", model.listenerCount() === 0);
    check("Unmount removes modal and plugin styles", !$("[role=dialog]") && document.head.children.length === 0);
  };
  return model;
}

console.log("[1] CRUD, exact identity and native revision persistence");
{
  const model = await mount();
  equal("Conservative preset starts off", value(0, "mode"), "off");
  check("Counting and cost limits are explained", body().includes("tool follow-ups") && body().includes("summary") && body().includes("local estimate"));
  check("Unknown models default off is explicit", body().includes("unlisted models always stay off"));
  await click("[data-handoff-add]");
  equal("New rule defaults off", value(1, "mode"), "off");
  check("Incomplete identity blocks save", $("[data-handoff-save]").disabled && $("input[aria-invalid=true]"));
  await input(1, "provider", " provider-b "); await input(1, "model", " model-b ");
  await input(1, "mode", "auto"); await input(1, "limit", "200"); await input(1, "checkpointAt", "160"); await input(1, "rolloverAt", "170");
  const ack = deferred();
  model.mutate = (...args) => ack.promise.then(() => model.succeed(...args));
  await click("[data-handoff-save]");
  check("Save waits for native acknowledgement", !$(".dsh-mf-toast") && $("[data-handoff-save]").disabled);
  equal("Whole config replaces continuation at loaded revision", model.mutations[0], [model.view.ns, [{ op: "set", path: ["continuation"], value: config([preset, { provider: "provider-b", model: "model-b", mode: "auto", limit: 200, checkpointAt: 160, rolloverAt: 170 }]) }], 7]);
  await act(async () => { model.emit("settings/document-updated", model.view.ns, 8); ack.resolve(); });
  check("Success appears only after acknowledgement", $(".dsh-mf-toast")?.textContent.includes("saved"));
  check("Own update during save does not conflict", !body().includes("changed elsewhere"));
  await click(".dsh-mf-modal-close"); await click("[data-handoff-open]");
  equal("Reopen reads saved value", value(1, "model"), "model-b");
  equal("Reopen retains saved auto mode", value(1, "mode"), "auto");
  model.mutate = null;
  await click('[data-handoff-delete="0"]'); await click("[data-handoff-save]");
  equal("Delete persists by replacing the rule list", model.view.value.continuation.rules.length, 1);
  await click('[data-handoff-delete="0"]');
  check("Empty list explains disabling all rules", body().includes("disables continuation rules for every model"));
  await click("[data-handoff-save]"); equal("Empty replacement disables every configured pair", model.view.value.continuation, config([]));
  await model.close();
}

console.log("[2] Invalid rows cannot be written");
{
  const model = await mount();
  const invalidCases = [
    ["provider", "   ", "Blank identity"], ["model", "x".repeat(257), "Oversized identity"], ["model", "bad" + String.fromCharCode(127), "Control character"],
    ["limit", "0", "Zero limit"], ["limit", "1.5", "Fractional limit"], ["limit", "9007199254740992", "Unsafe integer"],
    ["checkpointAt", "85", "Equal thresholds"], ["rolloverAt", "100", "Rollover at limit"],
  ];
  for (const [name, bad, label] of invalidCases) {
    const previous = value(0, name);
    await input(0, name, bad);
    check(label + " blocks save with a row error", $("[data-handoff-save]").disabled && $('[data-handoff-row="0"] [role=alert]'));
    await input(0, name, previous);
  }
  await click("[data-handoff-add]"); await input(1, "provider", " " + preset.provider + " "); await input(1, "model", preset.model);
  check("Duplicate normalized provider+model is rejected", $("[data-handoff-save]").disabled && $('[data-handoff-row="1"] [role=alert]').textContent.includes("only one rule"));
  equal("Invalid edits never reached mutate", model.mutations.length, 0);
  await model.close();
}

console.log("[3] Failure and revision conflict preserve drafts");
{
  const model = await mount();
  await input(0, "model", "unsaved-model");
  model.mutate = () => { throw Error("disk write failed"); };
  await click("[data-handoff-save]");
  equal("Write failure keeps identity draft", value(0, "model"), "unsaved-model");
  check("Write failure is visible without success toast", body().includes("Could not save") && !$(".dsh-mf-toast"));
  await click(".dsh-mf-modal-close"); await click("[data-handoff-open]");
  equal("Closing and reopening retains failed draft", value(0, "model"), "unsaved-model");
  model.mutate = () => { throw Object.assign(Error("settings/revision-conflict"), { code: "REVISION_CONFLICT" }); };
  await click("[data-handoff-save]");
  check("Native conflict blocks overwrite and explains reload", $("[data-handoff-save]").disabled && body().includes("changed elsewhere"));
  equal("Conflict keeps identity draft", value(0, "model"), "unsaved-model");
  model.view = { ...model.view, revision: 8, value: { continuation: config([{ ...preset, model: "saved-elsewhere" }]) } };
  await click(buttonText("Load saved rules (replace current edits)"));
  equal("Explicit reload replaces draft with saved document", value(0, "model"), "saved-elsewhere");
  await input(0, "model", "my-new-draft");
  const count = model.describes;
  await act(async () => { model.emit("settings/document-updated", "unrelated-plugin", 9); });
  equal("Unrelated namespace events are ignored", model.describes, count);
  model.view.revision++;
  await act(async () => { model.emit("settings/document-updated", model.view.ns, model.view.revision); });
  equal("External update preserves dirty rows", value(0, "model"), "my-new-draft");
  check("External revision change requires explicit reload", $("[data-handoff-save]").disabled && body().includes("changed elsewhere"));
  model.writable = false;
  await act(async () => { model.emit("connection/reset"); });
  check("Reconnect rechecks document writability", $("[data-handoff-field=model]").disabled && body().includes("read-only"));
  equal("Reconnect keeps unsaved rows", value(0, "model"), "my-new-draft");
  await model.close();
}

console.log("[3b] Gateway failure envelope surfaces as a save error");
{
  const model = await mount();
  model.mutate = () => ({ ok: false, error: { code: "settings/revision-conflict", message: "revision conflict" } });
  await input(0, "model", "envelope-draft");
  await click("[data-handoff-save]");
  check("Failure envelope blocks overwrite", $("[data-handoff-save]").disabled && body().includes("changed elsewhere"));
  equal("Failure envelope keeps draft", value(0, "model"), "envelope-draft");
  await model.close();
}

console.log("[4] Read-only, namespace safety and loading states");
{
  const scenarios = [
    [{ writable: false }, "read-only"], [{ hasDocument: false }, "read-only"], [{ noSettings: true }, "unavailable"], [{ noRemote: true }, "unavailable"],
    [{ namespaces: [] }, "No plugin settings match"],
    [{ namespaces: [{ ns: "a", schema, value: {}, revision: 0 }, { ns: "b", schema, value: {}, revision: 0 }] }, "Multiple plugin instances"],
    [{ view: { ns: "bad-document", schema, revision: 0, value: { continuation: { version: 2, rules: [] } } } }, "cannot be read"],
    [{ describe: () => { throw Error("connection failed"); } }, "Could not load"],
  ];
  for (const [options, message] of scenarios) {
    const model = await mount(options);
    check(message + " is visible and blocks writes", body().toLowerCase().includes(message.toLowerCase()) && $("[data-handoff-save]").disabled);
    equal("Unsafe or unavailable document receives no mutation", model.mutations.length, 0);
    await model.close();
  }
  const gate = deferred();
  const model = await mount({ describe: () => gate.promise });
  check("Loading is visible and save unavailable", body().includes("Loading") && $("[data-handoff-save]").disabled);
  equal("Both native listeners registered only after mount", model.listenerCount(), 2);
  await model.close();
  await act(async () => { gate.resolve({ writable: true, hasDocument: true, namespaces: [model.view] }); });
  check("Late load does not resurrect UI", !$("[role=dialog]") && !$(".dsh-mf-toast"));
}

console.log("[5] Rule cap, missing value default, locale parity and late save");
{
  const model = await mount({ view: { ns: "many-rules", schema, revision: 0, value: { continuation: config(Array.from({ length: 200 }, (_, i) => ({ ...preset, model: "model-" + i }))) } } });
  check("200 existing rules display with Add disabled", $$("[data-handoff-row]").length === 200 && $("[data-handoff-add]").disabled);
  await model.close();
  const defaults = await mount({ lang: "zh", view: { ns: "new-entry", schema, revision: 0, value: {} } });
  equal("Missing continuation uses conservative editable off preset", [value(0, "provider"), value(0, "model"), value(0, "mode"), value(0, "limit")], [preset.provider, preset.model, "off", "100"]);
  check("Chinese editor has translated title and counting explanation", body().includes("模型轮次与自动接续") && body().includes("工具") && !body().includes("handoff."));
  const en = JSON.parse(fs.readFileSync(path.join(root, "locale/en.json"), "utf8")).handoff;
  const zh = JSON.parse(fs.readFileSync(path.join(root, "locale/zh.json"), "utf8")).handoff;
  equal("Shipped Chinese and English settings keys match", Object.keys(en).sort(), Object.keys(zh).sort());
  await defaults.close();
  const late = await mount();
  const gate = deferred();
  late.mutate = () => gate.promise;
  await input(0, "mode", "remind"); await click("[data-handoff-save]");
  await late.close();
  await act(async () => { gate.resolve({ ...late.view, revision: 8 }); });
  check("Late save acknowledgement cannot show success after unmount", !$(".dsh-mf-toast") && !$("[role=dialog]"));
}
console.log("[6] Header slot lifecycle with Cordis service access protection");
{
  const model = await mount({ lang: "zh" });
  const trigger = $("[data-handoff-open]");
  await input(0, "model", "mobile-unsaved-draft");
  await click(buttonText("关闭"));
  check("Closing retains the guarded header entry", !$("[role=dialog]") && $("[data-handoff-open]") === trigger);
  await click(trigger);
  equal("Reopening retains the unsaved editor draft", value(0, "model"), "mobile-unsaved-draft");
  await click("[data-handoff-save]");
  equal("Guarded lookup saves with the existing Settings mutation contract", model.view.value.continuation.rules[0].model, "mobile-unsaved-draft");
  await act(async () => { document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  check("Escape closes the modal without losing the header", !$("[role=dialog]") && $("[data-handoff-open]") === trigger);
  await model.renderHeader(false);
  check("Header unmount disposes editor subscriptions", model.listenerCount() === 0);
  await model.renderHeader();
  await click("[data-handoff-open]");
  equal("Remounted header can reopen persisted rules", value(0, "model"), "mobile-unsaved-draft");
  check("No native slot error boundary is tripped", !model.headerError);
  await model.close();
}
console.log("[7] Live-host Schemastery refs envelope");
{
  const model = await mount({ view: { ns: "profile/envelope-entry", schema: envelope, revision: 3, value: { continuation: config([clone(preset)]) } } });
  equal("Envelope schema resolves the native namespace", $$("[data-handoff-row]").length, 1);
  await input(0, "mode", "remind");
  check("Envelope schema enables saving", !$("[data-handoff-save]").disabled);
  await click("[data-handoff-save]");
  equal("Envelope namespace keeps the native mutation contract", model.view.value.continuation.rules[0].mode, "remind");
  await model.close();
  const dangling = await mount({ view: { ns: "dangling-envelope", schema: { uid: 1, refs: { 1: { type: "object", dict: { continuation: 99 } } } }, revision: 0, value: {} } });
  check("Dangling refs stay unmatched and block writes", body().includes("No plugin settings match") && $("[data-handoff-save]").disabled);
  await dangling.close();
}
console.log("[8] Local model catalog picker");
{
  const model = await mount({});
  await flush();
  const picker = $('[data-handoff-pick="0"]');
  check("Picker renders from the Host remote.models.catalog (0.3.0 contract)", !!picker);
  check("0.4.0 service keys are queried first (remote:settings, remote:models)", model.remoteKeys.includes("remote:settings") && model.remoteKeys.includes("remote:models") && model.remoteKeys.includes("remote:session") === false);
  check("Dotted keys are not needed on a 0.4.0 Host", !model.remoteKeys.includes("remote.settings"));
  equal("Picker lists configured models by provider", [...picker.querySelectorAll("option")].map(option => option.textContent), ["Manual entry", "xingchi gpt-6.1-sol · xingchi/gpt-6.1-sol", "ciallo gpt-6-astra · ciallo/gpt-6-astra", "cn:deepseek-v4.1-flash"]);
  equal("Picker reflects the stored identity", picker.value, "magpie-responses\u0000xingchi/gpt-6.1-sol");
  await pick(0, "magpie-responses\u0000ciallo/gpt-6-astra");
  equal("Picking a model fills the provider", value(0, "provider"), "magpie-responses");
  equal("Picking a model fills the model id", value(0, "model"), "ciallo/gpt-6-astra");
  check("Picking marks the draft dirty", !$("[data-handoff-save]").disabled);
  await click("[data-handoff-save]");
  equal("Picked identity saves through the native contract", model.view.value.continuation.rules[0].model, "ciallo/gpt-6-astra");
  await input(0, "model", "not-in-catalog");
  equal("Typed identities fall back to manual entry", $('[data-handoff-pick="0"]').value, "");
  await model.close();

  const legacyHost = await mount({ legacy: true });
  await flush();
  check("A 0.2.x Host exposing remote.session.modelCatalog still renders the picker", !!$('[data-handoff-pick="0"]'));
  await legacyHost.close();

  const dotHost = await mount({ dotOnly: true });
  await flush();
  check("A 0.2/0.3 Host that only answers remote.settings / remote.models still renders the dialog", !!$('[data-handoff-pick="0"]') && body().includes("Model rounds"));
  check("Dotted keys are the fallback when the colon form is unknown", dotHost.remoteKeys.includes("remote:settings") && dotHost.remoteKeys.includes("remote.settings") && dotHost.remoteKeys.includes("remote.models"));
  await dotHost.close();

  const bothHost = await mount({ both: true });
  await flush();
  check("A Host exposing both sources renders the picker", !!$('[data-handoff-pick="0"]'));
  equal("remote.models.catalog wins when both exist", [bothHost.modelsCalls, bothHost.sessionCalls || 0], [1, 0]);
  await bothHost.close();

  const absent = await mount({ noCatalog: true });
  await flush();
  check("No catalog source at all keeps the text inputs", !$("[data-handoff-pick]") && !!$('[data-handoff-field="provider"]'));
  await absent.close();

  const failed = await mount({ catalogError: true });
  await flush();
  check("A failed catalog load is silent and keeps editing", !$("[data-handoff-pick]") && !!$('[data-handoff-field="model"]'));
  await failed.close();
}
await flush();
dom.window.close();
console.log("\n=== " + passed + " passed, 0 failed ===");
