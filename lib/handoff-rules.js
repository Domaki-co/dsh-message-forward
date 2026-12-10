export const CONFIG_VERSION = 1;
export const BUILTIN_RULES = Object.freeze([Object.freeze({
  provider: "magpie-responses",
  model: "xingchi/gpt-6.1-sol",
  mode: "off",
  limit: 100,
  checkpointAt: 80,
  rolloverAt: 85,
})]);

export class HandoffConfigError extends Error {
  constructor(code, field, index = null) {
    super(`Invalid handoff configuration: ${code} (${field})`);
    this.name = "HandoffConfigError";
    this.code = code;
    this.field = field;
    this.index = index;
  }
}

export function defaultConfig() {
  return { version: CONFIG_VERSION, rules: BUILTIN_RULES.map(rule => ({ ...rule })) };
}

export function validateConfig(value) {
  if (!value || value.version !== CONFIG_VERSION || !Array.isArray(value.rules)) {
    throw new HandoffConfigError("invalid-config", "rules");
  }
  if (value.rules.length > 200) throw new HandoffConfigError("too-many-rules", "rules");
  const keys = new Set();
  const rules = value.rules.map((rule, index) => {
    const result = {};
    for (const field of ["provider", "model"]) {
      if (typeof rule?.[field] !== "string" || !rule[field].trim() || rule[field].length > 256 || /[\u0000-\u001f\u007f]/u.test(rule[field])) {
        throw new HandoffConfigError("invalid-identity", field, index);
      }
      result[field] = rule[field].trim();
    }
    if (!["off", "remind", "auto"].includes(rule.mode)) throw new HandoffConfigError("invalid-mode", "mode", index);
    result.mode = rule.mode;
    for (const field of ["limit", "checkpointAt", "rolloverAt"]) {
      if (!Number.isSafeInteger(rule[field]) || rule[field] < 1) {
        throw new HandoffConfigError("invalid-threshold", field, index);
      }
      result[field] = rule[field];
    }
    if (!(result.checkpointAt < result.rolloverAt && result.rolloverAt < result.limit)) {
      throw new HandoffConfigError("invalid-order", "checkpointAt", index);
    }
    const key = ruleKey(result);
    if (keys.has(key)) throw new HandoffConfigError("duplicate-rule", "model", index);
    keys.add(key);
    return result;
  });
  return { version: CONFIG_VERSION, rules };
}

export function ruleKey({ provider, model }) {
  return JSON.stringify([provider, model]);
}

export function matchRule(config, selection) {
  if (!selection) return null;
  return config.rules.find(rule => rule.provider === selection.provider && rule.model === selection.model) ?? null;
}
