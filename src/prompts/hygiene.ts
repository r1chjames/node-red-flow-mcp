import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ERR_TIER_FORBIDDEN, tierAllows, type Tier } from "../tiers.js";

export const HYGIENE_PROMPTS = {
  flow_hygiene: "read",
} as const satisfies Record<string, Tier>;

type HygienePromptName = keyof typeof HYGIENE_PROMPTS;

const DESCRIPTION =
  "Nightly read-only flow-hygiene scan: report dead or disabled nodes, unprotected tabs, duplicate subscriptions and runtime errors.";

const INSTRUCTIONS = [
  "Run a read-only flow-hygiene pass over the live Node-RED flows. Report only: never call draft_patch, trigger_inject, draft_deploy or any other mutating tool.",
  "1. list_flows(include_disabled=true): collect every tab, its disabled flag, node count and protected flag.",
  '2. get_flow(id, format="outline") for each tab; note disabled or unreachable nodes, dead wires, tabs with hardware nodes but no catch node, and duplicate mqtt in subscriptions (same broker and topic).',
  "3. If the client has stage tier, open a scan draft with draft_begin(), run draft_validate(draft_id) for validator warnings, then draft_discard(draft_id). Never patch the draft.",
  "4. get_debug() for recent node.error()/node.warn() entries and get_status() for failing node badges; include them as unhandled-error findings.",
  '5. Output one ranked findings list, most severe first. For each finding give the tab id and label, the node id and name when relevant, the evidence, and the smallest suggested fix. If nothing is found, say "no findings".',
].join("\n");

export function buildHygienePrompt(
  name: HygienePromptName,
  callerTier: Tier,
  args: Record<string, unknown> = {},
): GetPromptResult {
  const required = HYGIENE_PROMPTS[name];
  let text: string;
  if (!tierAllows(callerTier, required)) {
    text = JSON.stringify({
      code: ERR_TIER_FORBIDDEN,
      prompt: name,
      required_tier: required,
      caller_tier: callerTier,
    });
  } else {
    const focus =
      typeof args.focus === "string" && args.focus.trim() !== "" ? `Focus: ${args.focus}` : undefined;
    text = focus ? [INSTRUCTIONS, focus].join("\n\n") : INSTRUCTIONS;
  }
  return { description: DESCRIPTION, messages: [{ role: "user", content: { type: "text", text } }] };
}

export function registerHygienePrompts(server: McpServer, callerTier: Tier): void {
  server.registerPrompt(
    "flow_hygiene",
    {
      description: DESCRIPTION,
      argsSchema: {
        focus: z.string().describe("Optional extra focus for the hygiene scan").optional(),
      },
    },
    (args) => buildHygienePrompt("flow_hygiene", callerTier, args),
  );
}
