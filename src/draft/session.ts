import { McpError } from "../errors.js";
import type { FlowsResponse, NodeRedNode } from "../nodered/types.js";
import type { DraftStore } from "./store.js";
import type { DraftOwner } from "./types.js";

export interface FlowSource {
  getFlows(): Promise<FlowsResponse>;
}

export interface DraftSession {
  store: DraftStore;
  client: FlowSource;
}

export interface BeginDraftInput {
  owner: DraftOwner;
  flow_ids?: string[];
  description?: string;
  ttlMs?: number;
}

export interface BeginDraftResult {
  draft_id: string;
  base_rev: string;
  expires_at: string;
  description?: string;
  flow_ids?: string[];
}

/** Deep-removes every `credentials` property; secrets are never snapshotted or persisted. */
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

export async function draftBegin(deps: DraftSession, input: BeginDraftInput): Promise<BeginDraftResult> {
  const { flows, rev } = await deps.client.getFlows();
  // Strip credential values defensively: Node-RED GET /flows may leak them in mocks/proxies,
  // and draft snapshots persist to disk. Credential key names are not needed for staging
  // (credential-preservation is enforced by #17's update_node omitting `credentials`).
  const snapshot = stripCredentialValues(flows) as NodeRedNode[];
  let flow_ids: string[] | undefined;
  if (input.flow_ids !== undefined) {
    if (input.flow_ids.length === 0) {
      throw new McpError("ERR_SCHEMA_VALIDATION", "flow_ids must contain at least one flow id", {
        flow_ids: [],
      });
    }
    const scoped = [...new Set(input.flow_ids)].sort();
    for (const id of scoped) {
      const found = flows.some((node) => node.id === id && (node.type === "tab" || node.type === "subflow"));
      if (!found) {
        throw new McpError("ERR_CONFIG_REF_MISSING", `Flow ${id} not found in live flows`, { flow_id: id });
      }
    }
    flow_ids = scoped;
  }
  const draft = deps.store.begin({
    owner: input.owner,
    base_rev: rev,
    flows: snapshot,
    ...(flow_ids !== undefined ? { flow_ids } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
  });
  return {
    draft_id: draft.draft_id,
    base_rev: draft.base_rev,
    expires_at: draft.expires_at,
    ...(draft.description !== undefined ? { description: draft.description } : {}),
    ...(draft.flow_ids !== undefined ? { flow_ids: draft.flow_ids } : {}),
  };
}

export interface DiscardResult {
  draft_id: string;
  discarded: true;
  existed: boolean;
}

export function draftDiscard(store: DraftStore, draft_id: string, ownerClient: string): DiscardResult {
  const existed = store.discard(draft_id, ownerClient);
  return { draft_id, discarded: true, existed };
}
