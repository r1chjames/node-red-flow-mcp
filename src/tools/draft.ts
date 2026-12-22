import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { draftBegin, draftDiscard, type FlowSource } from "../draft/session.js";
import { getSharedDraftStore, type DraftStore } from "../draft/store.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { clientFromEnv, invoke } from "./inspect.js";

export interface DraftToolsOptions {
  client?: FlowSource;
  store?: DraftStore;
}

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function stageTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, context: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape);
  registrar.registerTool({
    name,
    description,
    tier: "stage",
    inputSchema: shape,
    handler: (rawArgs: Record<string, unknown>, context: ServerContext) => {
      const parsed = schema.safeParse(rawArgs);
      if (!parsed.success) {
        return Promise.resolve(
          errorResult({
            code: "ERR_SCHEMA_VALIDATION",
            tool: name,
            message: `invalid arguments for tool "${name}"`,
            issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
          }),
        );
      }
      return handler(parsed.data, context);
    },
  });
}

export function registerDraftTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: DraftToolsOptions = {},
): void {
  const getStore = (): DraftStore => options.store ?? getSharedDraftStore();
  const getClient = (): FlowSource => options.client ?? clientFromEnv();

  stageTool(
    registrar,
    "draft_begin",
    "Begin a staged draft: snapshot live Node-RED flows and rev into a TTL'd draft; optionally scope edits to flow_ids (tabs/subflows). Nothing is deployed.",
    {
      flow_ids: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe("tab/subflow ids to make editable; omit for all flows"),
      description: z.string().min(1).max(500).optional().describe("short intent note"),
    },
    (args, context) =>
      invoke(() =>
        draftBegin(
          { store: getStore(), client: getClient() },
          {
            owner: { client: context.identity.client, tier: context.identity.tier },
            ...(args.flow_ids !== undefined ? { flow_ids: args.flow_ids } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
          },
        ),
      ),
  );

  stageTool(
    registrar,
    "draft_discard",
    "Discard a staged draft (idempotent). Missing or already-discarded drafts succeed with existed=false.",
    { draft_id: z.string().min(1).describe("draft id returned by draft_begin") },
    (args, context) => invoke(async () => draftDiscard(getStore(), args.draft_id, context.identity.client)),
  );
}
