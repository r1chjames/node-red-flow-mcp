import { z } from "zod";
import { anyProtectedFlowNode, protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import {
  buildDraftExport,
  computeDraftDiff,
  renderMermaidFlowchart,
  stripCredentialValues,
} from "../diff/index.js";
import { draftPatch, type PatchOp, type PatchSchemaSource } from "../draft/patch.js";
import { draftRebase } from "../draft/rebase.js";
import { draftBegin, draftDiscard, type FlowSource } from "../draft/session.js";
import { errorMessage } from "../deploy/health.js";
import { getSharedDraftStore, type DraftStore } from "../draft/store.js";
import { draftMetadata, type Draft, type DraftOpRecord } from "../draft/types.js";
import { McpError } from "../errors.js";
import { layoutDraft } from "../layout/layout.js";
import type { NodeRedNode } from "../nodered/types.js";
import { PaletteCache, schemaMapForFlows, type PaletteSource } from "../palette/cache.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import type { NodeSchemaLike, ValidationWarning } from "../validate/types.js";
import { validateDraft } from "../validate/validate.js";
import { clientFromEnv } from "../nodered/connection.js";
import { invoke, tool } from "./shared.js";

export interface DraftToolsOptions {
  client?: FlowSource & Partial<PaletteSource>;
  store?: DraftStore;
  /** Override the palette schema source used by add_node (tests). */
  schemas?: PatchSchemaSource;
  /** Shared palette cache invalidated by admin install/remove; defaults to one tied to `client`. */
  cache?: PaletteCache;
  /** Protected tab ids; defaults to the #31 env/file allowlist. */
  protectedFlows?: () => Set<string>;
}

const refSchema = z.string().min(1).max(128).describe('symbolic ref alias such as "$solar_in"');
const idSchema = z.string().min(1).max(128);
const fieldsSchema = z.record(z.string(), z.unknown()).describe("fields to merge into the target node");

const patchOpSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("add_tab"),
      ref: refSchema.optional(),
      id: idSchema.optional(),
      label: z.string().min(1),
      info: z.string().optional(),
    })
    .strict(),
  z.object({ op: z.literal("update_tab"), id: idSchema, fields: fieldsSchema }).strict(),
  z.object({ op: z.literal("remove_tab"), id: idSchema, force: z.boolean().optional() }).strict(),
  z
    .object({
      op: z.literal("add_subflow"),
      ref: refSchema.optional(),
      id: idSchema.optional(),
      name: z.string().min(1),
      info: z.string().optional(),
      category: z.string().optional(),
      in: z.array(z.unknown()).optional(),
      out: z.array(z.unknown()).optional(),
      env: z.array(z.unknown()).optional(),
    })
    .strict(),
  z.object({ op: z.literal("update_subflow"), id: idSchema, fields: fieldsSchema }).strict(),
  z
    .object({
      op: z.literal("add_node"),
      ref: refSchema.optional(),
      id: idSchema.optional(),
      z: z.string().min(1),
      type: z.string().min(1),
      fields: fieldsSchema.optional(),
    })
    .passthrough(),
  z.object({ op: z.literal("update_node"), id: idSchema, fields: fieldsSchema }).strict(),
  z.object({ op: z.literal("remove_node"), id: idSchema, force: z.boolean().optional() }).strict(),
  z
    .object({
      op: z.literal("wire"),
      from: z.string().min(1),
      port: z.number().int().optional(),
      to: z.string().min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal("unwire"),
      from: z.string().min(1),
      port: z.number().int().optional(),
      to: z.string().min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal("create_group"),
      ref: refSchema.optional(),
      id: idSchema.optional(),
      z: z.string().min(1),
      name: z.string().min(1),
      nodes: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal("add_comment"),
      ref: refSchema.optional(),
      id: idSchema.optional(),
      z: z.string().min(1),
      name: z.string().optional(),
      info: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
    })
    .strict(),
  z.object({ op: z.literal("set_disabled"), id: idSchema, disabled: z.boolean() }).strict(),
]);

/** Turns layout coordinate changes into replayable update_node ops for rebase. */
function geometryOps(before: NodeRedNode[], after: NodeRedNode[]): PatchOp[] {
  const beforeById = new Map(before.map((node) => [node.id, node] as const));
  const ops: PatchOp[] = [];
  for (const node of after) {
    if (node.type === "tab" || node.type === "subflow") continue;
    const previous = beforeById.get(node.id);
    if (!previous) continue;
    const fields: Record<string, unknown> = {};
    for (const key of ["x", "y", "w", "h"] as const) {
      if (node[key] !== undefined && previous[key] !== node[key]) fields[key] = node[key];
    }
    if (Object.keys(fields).length > 0) ops.push({ op: "update_node", id: node.id, fields });
  }
  return ops;
}

export function registerDraftTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: DraftToolsOptions = {},
): void {
  const getStore = (): DraftStore => options.store ?? getSharedDraftStore();
  const getClient = (): FlowSource => options.client ?? clientFromEnv();
  const protectedIds = (): Set<string> => options.protectedFlows?.() ?? protectedFlowsFromEnv();
  let schemas = options.schemas;
  const getSchemas = (): PatchSchemaSource => {
    if (schemas) return schemas;
    if (options.cache) {
      schemas = options.cache;
      return schemas;
    }
    const resolved = options.client ?? clientFromEnv();
    if (typeof resolved.getNodes !== "function" || typeof resolved.getNodesHtml !== "function") {
      throw new Error("node-red-flow-mcp: draft_patch add_node needs a palette-capable Node-RED client");
    }
    schemas = new PaletteCache({ source: resolved as PaletteSource });
    return schemas;
  };

  tool(
    registrar,
    "stage",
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

  tool(
    registrar,
    "stage",
    "draft_patch",
    "Apply an ordered, atomic batch of semantic ops to a staged draft: add/update/remove tabs and subflows, add/update/remove nodes, wire/unwire, create_group, add_comment, set_disabled. $ref aliases resolve to deterministic 16-hex node ids; any failing op rolls the draft back unchanged and names its 0-based op index.",
    {
      draft_id: z.string().min(1).describe("draft id returned by draft_begin"),
      ops: z.array(patchOpSchema).min(1).describe("ordered batch of semantic ops; applied atomically"),
    },
    (args, context) =>
      invoke(() =>
        draftPatch(
          { store: getStore() },
          {
            draft_id: args.draft_id,
            ownerClient: context.identity.client,
            callerTier: context.identity.tier,
            ops: args.ops as PatchOp[],
            schemas: getSchemas(),
          },
        ),
      ),
  );

  tool(
    registrar,
    "stage",
    "draft_diff",
    "Diff the staged draft against live Node-RED flows: summary lines per flow, detailed node/field changes with unified diffs for function/template bodies, or a Mermaid flowchart (added/modified/removed classes). Returns ERR_STALE_REV when live rev differs from draft base_rev.",
    {
      draft_id: z.string().min(1).describe("draft id returned by draft_begin"),
      format: z
        .enum(["summary", "detailed", "mermaid"])
        .optional()
        .describe("diff view; defaults to summary"),
    },
    (args, context) =>
      invoke(async () => {
        const draft = getStore().get(args.draft_id, context.identity.client);
        const live = await getClient().getFlows();
        if (live.rev !== draft.base_rev) {
          throw new McpError(
            "ERR_STALE_REV",
            `live rev ${live.rev} differs from draft base_rev ${draft.base_rev}; call draft_rebase first`,
            { draft_id: draft.draft_id, base_rev: draft.base_rev, live_rev: live.rev },
          );
        }
        const format = args.format ?? "summary";
        const diff = computeDraftDiff(live.flows, draft.flows, draft.base_rev);
        const protectedFlags = new Map(
          diff.flows.map((flow) => [
            flow.flow_id,
            anyProtectedFlowNode(
              [
                draft.flows.find((node) => node.id === flow.flow_id),
                live.flows.find((node) => node.id === flow.flow_id),
                { id: flow.flow_id, label: flow.label },
              ],
              protectedIds(),
            ),
          ]),
        );
        if (format === "mermaid") {
          return {
            draft_id: draft.draft_id,
            format,
            base_rev: draft.base_rev,
            changed: diff.changed,
            totals: diff.totals,
            mermaid: renderMermaidFlowchart(live.flows, draft.flows),
          };
        }
        if (format === "detailed") {
          return {
            draft_id: draft.draft_id,
            format,
            base_rev: draft.base_rev,
            changed: diff.changed,
            totals: diff.totals,
            flows: diff.flows.map((flow) => ({
              flow_id: flow.flow_id,
              label: flow.label,
              type: flow.type,
              changed: flow.changed,
              protected: protectedFlags.get(flow.flow_id) ?? false,
              lines: flow.lines,
              added: flow.added,
              modified: flow.modified,
              removed: flow.removed,
            })),
          };
        }
        return {
          draft_id: draft.draft_id,
          format,
          base_rev: draft.base_rev,
          changed: diff.changed,
          totals: diff.totals,
          flows: diff.flows.map((flow) => ({
            flow_id: flow.flow_id,
            label: flow.label,
            type: flow.type,
            changed: flow.changed,
            protected: protectedFlags.get(flow.flow_id) ?? false,
            lines: flow.lines,
            added: flow.added.map((node) => node.id),
            modified: flow.modified.map((node) => ({
              id: node.id,
              fields: (node.fields ?? []).map((change) => change.field),
            })),
            removed: flow.removed.map((node) => node.id),
          })),
        };
      }),
  );

  tool(
    registrar,
    "stage",
    "draft_export",
    "Return paste-ready Node-RED import JSON for one tab/subflow (flow_id must be inside the draft's flow_ids scope) or the draft's scope: tab node, contained nodes/groups/comments, referenced subflow definitions and referenced config nodes once globally. No credentials or draft metadata.",
    {
      draft_id: z.string().min(1).describe("draft id returned by draft_begin"),
      flow_id: z
        .string()
        .min(1)
        .optional()
        .describe("tab/subflow id to export; omit to export the draft's flow_ids scope or all flows"),
    },
    (args, context) =>
      invoke(async () =>
        buildDraftExport(getStore().get(args.draft_id, context.identity.client), args.flow_id),
      ),
  );

  tool(
    registrar,
    "stage",
    "draft_rebase",
    "Re-fetch live flows after ERR_STALE_REV and replay the draft's ordered patch ops against the new base atomically. No-op when rev matches; named conflicts (op_index, op, target_id, message) leave the draft untouched.",
    { draft_id: z.string().min(1).describe("draft id returned by draft_begin") },
    (args, context) =>
      invoke(async () => {
        const client = getClient() as FlowSource & Partial<PaletteSource>;
        let schemas: PatchSchemaSource | undefined = options.schemas;
        if (
          schemas === undefined &&
          typeof client.getNodes === "function" &&
          typeof client.getNodesHtml === "function"
        ) {
          schemas = getSchemas();
        }
        return draftRebase(
          { store: getStore(), client, ...(schemas !== undefined ? { schemas } : {}) },
          { draft_id: args.draft_id, ownerClient: context.identity.client },
        );
      }),
  );

  tool(
    registrar,
    "stage",
    "draft_layout",
    "Layered DAG auto-layout for a staged draft on the 20px grid; preserves existing coordinates unless relayout_all or touched_node_ids. Mutates and persists the draft, recording replayable coordinate ops for rebase.",
    {
      draft_id: z.string().min(1).describe("draft id returned by draft_begin"),
      flow_id: z.string().min(1).optional().describe("tab/subflow id to lay out; omit for the draft scope"),
      relayout_all: z.boolean().optional().describe("re-layout every node instead of only new/touched ones"),
      touched_node_ids: z.array(z.string().min(1)).optional().describe("node ids to force onto the grid"),
    },
    (args, context) =>
      invoke(async () => {
        const store = getStore();
        const draft = store.get(args.draft_id, context.identity.client);
        const result = layoutDraft(draft, {
          ...(args.flow_id !== undefined ? { flow_id: args.flow_id } : {}),
          ...(args.relayout_all !== undefined ? { relayout_all: args.relayout_all } : {}),
          ...(args.touched_node_ids !== undefined ? { touched_node_ids: args.touched_node_ids } : {}),
        });
        const seq = draft.seq + 1;
        const touched = [...new Set([...result.placed_node_ids, ...result.recomputed_group_ids])];
        const record: DraftOpRecord = {
          seq,
          tool: "draft_layout",
          at: new Date().toISOString(),
          touched,
          summary: `layout: ${result.placed_node_ids.length} placed, ${result.processed_flow_ids.length} flow(s)`,
          ops: geometryOps(draft.flows, result.flows),
        };
        const candidate: Draft = { ...draft, flows: result.flows, seq, ops: [...draft.ops, record] };
        store.save(candidate);
        draft.flows = candidate.flows;
        draft.seq = candidate.seq;
        draft.ops = candidate.ops;
        return {
          draft_id: draft.draft_id,
          seq,
          processed_flow_ids: result.processed_flow_ids,
          placed_node_ids: result.placed_node_ids,
          untouched_node_ids: result.untouched_node_ids,
          recomputed_group_ids: result.recomputed_group_ids,
          draft: draftMetadata(draft),
        };
      }),
  );

  tool(
    registrar,
    "stage",
    "draft_validate",
    "Read-only validation of a staged draft: hard errors, warnings and blast radius using palette-derived schemas and live base flows when available.",
    {
      draft_id: z.string().min(1).describe("draft id returned by draft_begin"),
      deployment_type: z
        .enum(["nodes", "flows", "full"])
        .optional()
        .describe("intended deploy scope: nodes, flows or full; informational, defaults to nodes"),
    },
    (args, context) =>
      invoke(async () => {
        const draft = getStore().get(args.draft_id, context.identity.client);
        // A skipped check must be visible: without it the result looks complete but is not.
        const skipped: ValidationWarning[] = [];
        let schemaMap: Map<string, NodeSchemaLike> | undefined;
        try {
          let source: PatchSchemaSource | undefined = options.schemas;
          if (source === undefined) {
            const resolved = getClient() as FlowSource & Partial<PaletteSource>;
            if (typeof resolved.getNodes === "function" && typeof resolved.getNodesHtml === "function") {
              source = getSchemas();
            }
          }
          schemaMap = source === undefined ? undefined : await schemaMapForFlows(draft.flows, source);
        } catch (error) {
          skipped.push({
            code: "palette_unavailable",
            message: `Node types and their fields were not checked: ${errorMessage(error)}`,
          });
        }
        let baseFlows: NodeRedNode[] | undefined;
        try {
          const live = await getClient().getFlows();
          if (live.rev === draft.base_rev) {
            // Strip credentials so blast-radius signatures match sanitized drafts;
            // credential-presence detection relies on palette schema credentials.
            baseFlows = stripCredentialValues(live.flows) as NodeRedNode[];
          } else {
            skipped.push({
              code: "baseline_unavailable",
              message:
                "Live flows changed since this draft began, so errors may already exist there; run draft_rebase",
              base_rev: draft.base_rev,
              live_rev: live.rev,
            });
          }
        } catch (error) {
          // The draft can still be checked on its own.
          skipped.push({
            code: "baseline_unavailable",
            message: `Could not compare with the live flows, so errors may already exist there: ${errorMessage(error)}`,
          });
        }
        const result = validateDraft(draft, {
          ...(schemaMap !== undefined ? { schemas: schemaMap } : {}),
          ...(baseFlows !== undefined ? { base_flows: baseFlows } : {}),
          // Blast radius must report protected tabs (invariant 8); defaults to the #31 allowlist.
          protectedFlows: protectedIds(),
        });
        return {
          draft_id: draft.draft_id,
          deployment_type: args.deployment_type ?? "nodes",
          ...result,
          warnings: [...skipped, ...result.warnings],
        };
      }),
  );

  tool(
    registrar,
    "stage",
    "draft_discard",
    "Discard a staged draft (idempotent). Missing or already-discarded drafts succeed with existed=false.",
    { draft_id: z.string().min(1).describe("draft id returned by draft_begin") },
    (args, context) => invoke(async () => draftDiscard(getStore(), args.draft_id, context.identity.client)),
  );
}
