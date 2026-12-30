import Schema from "@deepseek-ai/schemastery";
import { defaultConfig, validateConfig } from "./handoff-rules.js";
import { installHandoff } from "./handoff-host.js";

const threshold = () => Schema.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required();
export const Config = Schema.object({
  continuation: Schema.object({
    version: Schema.const(1).default(1),
    rules: Schema.array(Schema.object({
      provider: Schema.string().required(),
      model: Schema.string().required(),
      mode: Schema.union([Schema.const("off"), Schema.const("remind"), Schema.const("auto")]).required(),
      limit: threshold(),
      checkpointAt: threshold(),
      rolloverAt: threshold(),
    })).required(),
  }).default(defaultConfig()).volatile(),
});

export const inject = [];

export async function apply(ctx, config) {
  ctx.inject(["tools", "sessionController", "agents", "permissionPresets", "llm", "sessions", "workspaceRegistry", "sandboxPolicy", "approval", "shell", "agentPresets"], async child => {
    try {
      const [tools, llm, sandbox, approval, session] = await Promise.all([
        import("@deepseek-ai/dsh-tools"),
        import("@deepseek-ai/dsh-llm"),
        import("@deepseek-ai/dsh-sandbox-policy"),
        import("@deepseek-ai/dsh-user-approval"),
        import("@deepseek-ai/dsh-session-store"),
      ]);
      if (typeof session.appendPluginRecord !== "function") throw new Error("@deepseek-ai/dsh-session-store does not export appendPluginRecord");
      const getConfig = () => validateConfig(config?.continuation?.get ? config.continuation.get() : defaultConfig());
      installHandoff(child, getConfig, { defineTool: tools.defineTool, createUserMessage: llm.createUserMessage, isAgentLoopRequest: llm.isAgentLoopRequest, setSandboxMode: sandbox.setSandboxMode, setApprovalPolicy: approval.setApprovalPolicy, appendPluginRecord: session.appendPluginRecord });
    } catch (error) {
      child.logger?.warn?.("Continuation host APIs are unavailable; manual message forwarding remains available. %s", error.message);
    }
  });
}
