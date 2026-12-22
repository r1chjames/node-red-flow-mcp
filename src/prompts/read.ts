import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ERR_TIER_FORBIDDEN, tierAllows, type Tier } from "../tiers.js";

export const READ_PROMPTS = {
  explain_flow: "read",
  diagnose_flow: "read",
} as const satisfies Record<string, Tier>;

function buildResult(
  name: keyof typeof READ_PROMPTS,
  description: string,
  callerTier: Tier,
  args: unknown,
): GetPromptResult {
  const required = READ_PROMPTS[name];
  const text = JSON.stringify(
    !tierAllows(callerTier, required)
      ? { code: ERR_TIER_FORBIDDEN, prompt: name, required_tier: required, caller_tier: callerTier }
      : {
          status: "tools_unavailable",
          message: "tools unavailable until M1",
          prompt: name,
          args: args ?? {},
        },
  );
  return { description, messages: [{ role: "user", content: { type: "text", text } }] };
}

export function registerReadPrompts(server: McpServer, callerTier: Tier): void {
  server.registerPrompt(
    "explain_flow",
    {
      description: "Explain what a flow does using the read-tier inspection tools.",
      argsSchema: { flow_id: z.string().describe("Flow tab id or label").optional() },
    },
    (args) =>
      buildResult(
        "explain_flow",
        "Explain what a flow does using the read-tier inspection tools.",
        callerTier,
        args,
      ),
  );

  server.registerPrompt(
    "diagnose_flow",
    {
      description: "Diagnose a failing flow using read-tier inspection and debug tools.",
      argsSchema: {
        flow_id: z.string().describe("Flow tab id or label").optional(),
        symptom: z.string().describe("Observed symptom or error").optional(),
      },
    },
    (args) =>
      buildResult(
        "diagnose_flow",
        "Diagnose a failing flow using read-tier inspection and debug tools.",
        callerTier,
        args,
      ),
  );
}
