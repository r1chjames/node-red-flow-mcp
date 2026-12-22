import { isMcpError } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import { applyPatchOps, type PatchOp, type PatchSchemaSource } from "./patch.js";
import type { FlowSource } from "./session.js";
import type { DraftStore } from "./store.js";
import { draftMetadata, type Draft, type DraftMetadata } from "./types.js";

export interface RebaseConflict {
  /** 0-based index in the flattened ordered replay sequence of applied PatchOps. */
  op_index: number;
  /** PatchOp name (or tool name when the record has no replayable payload). */
  op: string;
  target_id: string | null;
  message: string;
}

export interface DraftRebaseInput {
  draft_id: string;
  ownerClient: string;
}

export interface DraftRebaseResult {
  ok: boolean;
  draft_id: string;
  rebased: boolean;
  base_rev: string;
  applied_ops: number;
  conflicts: RebaseConflict[];
  draft: DraftMetadata;
}

export interface DraftRebaseDeps {
  store: DraftStore;
  client: FlowSource;
  schemas?: PatchSchemaSource;
}

function stripCredentialValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripCredentialValues(item));
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "credentials") continue;
      copy[key] = stripCredentialValues(entry);
    }
    return copy;
  }
  return value;
}

function targetIdOf(op: PatchOp | undefined, details: Record<string, unknown> | undefined): string | null {
  for (const candidate of [details?.id, details?.flow_id]) {
    if (typeof candidate === "string" && candidate !== "") return candidate;
  }
  if (!op) return null;
  const record = op as Record<string, unknown>;
  for (const key of ["id", "from", "z", "to"]) {
    const value = record[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

/**
 * Re-fetches live flows and replays the draft's ordered PatchOp payloads against the new base.
 * All-or-nothing: on any conflict the stored draft is left untouched.
 */
export async function draftRebase(
  deps: DraftRebaseDeps,
  input: DraftRebaseInput,
): Promise<DraftRebaseResult> {
  const draft = deps.store.get(input.draft_id, input.ownerClient);
  const live = await deps.client.getFlows();

  if (live.rev === draft.base_rev) {
    return {
      ok: true,
      draft_id: draft.draft_id,
      rebased: false,
      base_rev: draft.base_rev,
      applied_ops: 0,
      conflicts: [],
      draft: draftMetadata(draft),
    };
  }

  const baseFlows = stripCredentialValues(live.flows) as NodeRedNode[];
  let workingFlows = structuredClone(baseFlows);
  let workingRefs: Record<string, string> = {};
  let workingFlowIds: string[] | undefined = draft.scope_flow_ids
    ? [...draft.scope_flow_ids]
    : draft.flow_ids
      ? [...draft.flow_ids]
      : undefined;
  let appliedOps = 0;
  let flatIndex = 0;
  const conflicts: RebaseConflict[] = [];

  for (let recordIndex = 0; recordIndex < draft.ops.length; recordIndex += 1) {
    const record = draft.ops[recordIndex];
    if (!Array.isArray(record.ops)) {
      conflicts.push({
        op_index: flatIndex,
        op: record.tool,
        target_id: record.touched[0] ?? null,
        message: `draft op record #${recordIndex} (${record.tool}) has no replayable patch payload; discard and re-apply the change`,
      });
      break;
    }
    const ops = record.ops;
    if (ops.length === 0) continue;
    const candidate: Draft = {
      draft_id: draft.draft_id,
      owner: draft.owner,
      base_rev: live.rev,
      created_at: draft.created_at,
      expires_at: draft.expires_at,
      flows: workingFlows,
      seq: draft.seq,
      ops: draft.ops,
      refs: workingRefs,
      ...(workingFlowIds !== undefined ? { flow_ids: workingFlowIds } : {}),
      ...(draft.description !== undefined ? { description: draft.description } : {}),
    };
    try {
      const result = await applyPatchOps(candidate, ops, {
        ...(deps.schemas !== undefined ? { schemas: deps.schemas } : {}),
      });
      workingFlows = result.flows;
      workingRefs = result.refs;
      if (result.flowIds !== undefined) workingFlowIds = result.flowIds;
      appliedOps += ops.length;
      flatIndex += ops.length;
    } catch (error) {
      const details = isMcpError(error) ? error.details : undefined;
      const subIndex =
        details && typeof details.op_index === "number" && Number.isInteger(details.op_index)
          ? details.op_index
          : 0;
      const failingOp = ops[subIndex] ?? ops[0];
      conflicts.push({
        op_index: flatIndex + subIndex,
        op: failingOp?.op ?? record.tool,
        target_id: targetIdOf(failingOp, details),
        message: error instanceof Error ? error.message : String(error),
      });
      break;
    }
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      draft_id: draft.draft_id,
      rebased: false,
      base_rev: draft.base_rev,
      applied_ops: 0,
      conflicts,
      draft: draftMetadata(draft),
    };
  }

  const candidate: Draft = {
    ...draft,
    base_rev: live.rev,
    flows: workingFlows,
    refs: workingRefs,
    ...(workingFlowIds !== undefined ? { flow_ids: workingFlowIds } : {}),
  };
  if (workingFlowIds === undefined) delete candidate.flow_ids;
  deps.store.save(candidate);
  draft.base_rev = candidate.base_rev;
  draft.flows = candidate.flows;
  draft.refs = candidate.refs;
  if (candidate.flow_ids !== undefined) draft.flow_ids = candidate.flow_ids;
  else delete draft.flow_ids;
  return {
    ok: true,
    draft_id: draft.draft_id,
    rebased: true,
    base_rev: draft.base_rev,
    applied_ops: appliedOps,
    conflicts: [],
    draft: draftMetadata(draft),
  };
}
