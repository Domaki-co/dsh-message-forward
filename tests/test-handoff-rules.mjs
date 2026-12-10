import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig, validateConfig, matchRule, HandoffConfigError } from "../lib/handoff-rules.js";

const custom = (patch = {}) => ({ provider: "provider-a", model: "model-a", mode: "auto", limit: 200, checkpointAt: 170, rolloverAt: 180, ...patch });
const config = (rules) => ({ version: 1, rules });

test("defaults are disabled and independent; an empty rule set stays empty", () => {
  const a = defaultConfig();
  assert.equal(a.rules[0].mode, "off");
  a.rules[0].mode = "auto";
  assert.equal(defaultConfig().rules[0].mode, "off");
  assert.deepEqual(validateConfig(config([])), config([]));
});

test("custom providers and thresholds match only the exact provider/model pair", () => {
  const rules = validateConfig(config([custom(), custom({ provider: "provider-b", mode: "remind" })]));
  assert.equal(matchRule(rules, { provider: "provider-a", model: "model-a", reasoningEffort: "high" }).rolloverAt, 180);
  assert.equal(matchRule(rules, { provider: "provider-b", model: "model-a" }).mode, "remind");
  for (const selection of [null, {}, { provider: "provider-a", model: "model-a-preview" }, { provider: "unknown", model: "model-a" }]) assert.equal(matchRule(rules, selection), null);
});

test("trimmed identities cannot silently create duplicate or ambiguous rules", () => {
  assert.throws(() => validateConfig(config([custom(), custom({ provider: " provider-a " })])), { code: "duplicate-rule", index: 1 });
  assert.equal(validateConfig(config([custom({ model: " model-a " })])).rules[0].model, "model-a");
  for (const patch of [{ provider: "" }, { model: "  " }, { provider: "x\ny" }, { model: "x".repeat(257) }, { model: 1 }]) assert.throws(() => validateConfig(config([custom(patch)])), HandoffConfigError);
  assert.doesNotThrow(() => validateConfig(config([custom({ provider: "a/b", model: "c" }), custom({ provider: "a", model: "b/c" })])));
});

test("unsafe thresholds, modes and version changes are rejected before use", () => {
  for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "80", null]) {
    for (const field of ["limit", "checkpointAt", "rolloverAt"]) assert.throws(() => validateConfig(config([custom({ [field]: value })])), { code: "invalid-threshold", field });
  }
  for (const patch of [{ checkpointAt: 180 }, { checkpointAt: 190 }, { rolloverAt: 200 }, { rolloverAt: 210 }]) assert.throws(() => validateConfig(config([custom(patch)])), { code: "invalid-order" });
  assert.throws(() => validateConfig(config([custom({ mode: "automatic" })])), { code: "invalid-mode" });
  assert.throws(() => validateConfig({ version: 2, rules: [] }), HandoffConfigError);
  assert.throws(() => validateConfig(config(Array(201).fill(custom()))), { code: "too-many-rules" });
  for (const input of [null, {}, { version: 1 }, { version: 1, rules: "auto" }]) assert.throws(() => validateConfig(input), HandoffConfigError);
});
