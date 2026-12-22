import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ERR_TIER_FORBIDDEN, tierAllows, type Tier } from "../tiers.js";

export const AUTHORING_PROMPTS = {
  author_flow_from_spec: "read",
  review_change: "read",
} as const satisfies Record<string, Tier>;

type AuthoringPromptName = keyof typeof AUTHORING_PROMPTS;

const DESCRIPTIONS: Record<AuthoringPromptName, string> = {
  author_flow_from_spec: "Author a Node-RED flow through the staged draft workflow.",
  review_change: "Review a staged Node-RED draft change before deploy.",
};

const INSTRUCTIONS: Record<AuthoringPromptName, string> = {
  author_flow_from_spec: [
    "Author a Node-RED flow with the staged authoring tools:",
    "1. Inspect first: list_flows, get_flow, list_config_nodes, get_node_schema.",
    "2. draft_begin (scope flow_ids where possible) -> draft_id, base_rev.",
    "3. draft_patch with an ordered batch of semantic ops: add_tab/add_subflow/add_node/update_node/wire/create_group/add_comment/set_disabled. Use $ref aliases for new ids; update config nodes in place and never send empty credentials.",
    "4. draft_layout(draft_id, flow_id?) to place nodes on the 20px grid (relayout_all? / touched_node_ids? optional).",
    "5. draft_validate(draft_id, deployment_type?) and fix every error before continuing.",
    '6. draft_diff(draft_id, format="detailed") and draft_diff(draft_id, format="mermaid") to check nodes, fields, bodies and wiring.',
    "7. draft_export(draft_id, flow_id?) for paste-ready Node-RED JSON when manual import is needed; deployment is a separate deploy-tier step.",
    "If any tool returns ERR_STALE_REV, call draft_rebase(draft_id), inspect any named conflicts, and re-validate. Never force or overwrite upstream edits.",
  ].join("\n"),
  review_change: [
    "Review a staged Node-RED draft change before deploy:",
    '1. draft_diff(draft_id, format="detailed"): read every node/field change and every unified diff for function/template bodies.',
    '2. draft_diff(draft_id, format="mermaid"): verify tabs, edges and added/modified/removed nodes.',
    "3. draft_validate(draft_id, deployment_type?): require ok:true; report warnings and blast radius.",
    "4. Check invariants: config nodes updated in place (no delete-and-recreate, no blank credentials), new tabs disabled, protected flows flagged for approval, minimal deploy scope.",
    "5. On ERR_STALE_REV call draft_rebase(draft_id), review conflicts, then re-run draft_validate.",
    "Return a short list of findings and a clear approve/request-changes verdict. Do not deploy.",
  ].join("\n"),
};

export function buildAuthoringPrompt(
  name: AuthoringPromptName,
  callerTier: Tier,
  args: Record<string, unknown> = {},
): GetPromptResult {
  const required = AUTHORING_PROMPTS[name];
  const description = DESCRIPTIONS[name];
  let text: string;
  if (!tierAllows(callerTier, required)) {
    text = JSON.stringify({
      code: ERR_TIER_FORBIDDEN,
      prompt: name,
      required_tier: required,
      caller_tier: callerTier,
    });
  } else {
    const extra: string[] = [];
    if (name === "author_flow_from_spec") {
      if (typeof args.spec === "string" && args.spec.trim() !== "") extra.push(`Spec:\n${args.spec}`);
      if (typeof args.flow_id === "string" && args.flow_id.trim() !== "") {
        extra.push(`Target flow: ${args.flow_id}`);
      }
    }
    if (name === "review_change" && typeof args.draft_id === "string" && args.draft_id.trim() !== "") {
      extra.push(`Draft to review: ${args.draft_id}`);
    }
    if (typeof args.focus === "string" && args.focus.trim() !== "") extra.push(`Focus: ${args.focus}`);
    text = [INSTRUCTIONS[name], ...extra].join("\n\n");
  }
  return { description, messages: [{ role: "user", content: { type: "text", text } }] };
}

export function registerAuthoringPrompts(server: McpServer, callerTier: Tier): void {
  server.registerPrompt(
    "author_flow_from_spec",
    {
      description: DESCRIPTIONS.author_flow_from_spec,
      argsSchema: {
        spec: z.string().describe("Flow behaviour or requirements to implement").optional(),
        flow_id: z.string().describe("Existing tab id to extend, if any").optional(),
      },
    },
    (args) => buildAuthoringPrompt("author_flow_from_spec", callerTier, args),
  );

  server.registerPrompt(
    "review_change",
    {
      description: DESCRIPTIONS.review_change,
      argsSchema: {
        draft_id: z.string().describe("Draft id to review").optional(),
        focus: z.string().describe("Optional extra focus for the review").optional(),
      },
    },
    (args) => buildAuthoringPrompt("review_change", callerTier, args),
  );
}
