import type { NodeRedNode } from "../nodered/types.js";
import type { Tier } from "../tiers.js";
import type { PatchOp } from "./patch.js";

/** Client that began the draft and its tier at begin time. */
export interface DraftOwner {
  client: string;
  tier: Tier;
}

/** One applied mutation (patch/rebase/layout); seq matches the draft seq it produced. */
export interface DraftOpRecord {
  seq: number;
  tool: string;
  at: string;
  /** Affected node/flow ids. */
  touched: string[];
  summary?: string;
  /** Applied PatchOp payloads for rebase replay; absent on records written before #20. */
  ops?: PatchOp[];
}

export interface Draft {
  draft_id: string;
  owner: DraftOwner;
  base_rev: string;
  created_at: string;
  expires_at: string;
  description?: string;
  /** Absent = whole flow set editable; present = only these tab/subflow ids editable (other flows read-only). */
  flow_ids?: string[];
  /** Begin-time flow_ids scope, never mutated by remove_tab; rebase seeds replay scope from it. */
  scope_flow_ids?: string[];
  /** Full live flow array snapshotted at draft_begin; the single mutable model #17/#18/#19/#20 read. */
  flows: NodeRedNode[];
  /** Starts at 0 and increments on every mutation. */
  seq: number;
  /** Ordered mutation log for rebase replay. */
  ops: DraftOpRecord[];
  /** Maps draft-local symbolic $ref aliases to node ids. */
  refs: Record<string, string>;
}

export interface DraftMetadata {
  draft_id: string;
  owner: DraftOwner;
  base_rev: string;
  created_at: string;
  expires_at: string;
  description?: string;
  flow_ids?: string[];
  seq: number;
  flow_count: number;
  op_count: number;
}

export function draftMetadata(draft: Draft): DraftMetadata {
  const meta: DraftMetadata = {
    draft_id: draft.draft_id,
    owner: draft.owner,
    base_rev: draft.base_rev,
    created_at: draft.created_at,
    expires_at: draft.expires_at,
    seq: draft.seq,
    flow_count: draft.flows.length,
    op_count: draft.ops.length,
  };
  if (draft.description !== undefined) meta.description = draft.description;
  if (draft.flow_ids !== undefined) meta.flow_ids = draft.flow_ids;
  return meta;
}

export function draftFlowInScope(draft: Pick<Draft, "flow_ids">, flowId: string): boolean {
  return draft.flow_ids === undefined || draft.flow_ids.includes(flowId);
}
