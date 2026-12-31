import type { Draft } from "../draft/types.js";
import { McpError } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import { redactSecrets } from "../sensitive.js";
import { deepStripCredentials } from "./diff.js";

export interface DraftExportResult {
  draft_id: string;
  flow_ids: string[];
  count: number;
  /** Paste-ready Node-RED import JSON array (no credentials, no draft metadata). */
  flows: NodeRedNode[];
}

function isFlowDefinition(node: NodeRedNode): boolean {
  return node.type === "tab" || node.type === "subflow";
}

function isConfigNode(node: NodeRedNode): boolean {
  if (typeof node.z === "string" && node.z !== "") return false;
  return !["tab", "subflow", "group", "comment"].includes(node.type) && !node.type.startsWith("subflow:");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function referencesId(value: unknown, id: string, depth = 0): boolean {
  if (typeof value === "string") return value === id;
  if (Array.isArray(value)) return value.some((entry) => referencesId(entry, id, depth + 1));
  if (isPlainRecord(value) && depth < 8) {
    return Object.entries(value).some(
      ([key, entry]) => key !== "credentials" && referencesId(entry, id, depth + 1),
    );
  }
  return false;
}

function nodeReferences(node: NodeRedNode, id: string): boolean {
  return Object.entries(node).some(
    ([key, value]) => !["id", "credentials"].includes(key) && referencesId(value, id),
  );
}

function rank(node: NodeRedNode): number {
  if (isFlowDefinition(node)) return 0;
  if (isConfigNode(node)) return 2;
  return 1;
}

/**
 * Builds a paste-ready Node-RED import JSON array for one tab/subflow or the draft's scope:
 * flow definition(s), contained nodes/groups/comments, referenced subflow definitions,
 * and referenced config nodes once globally. `flow_id`, when given, must lie within the
 * draft's `flow_ids` scope.
 */
export function buildDraftExport(draft: Draft, flowId?: string): DraftExportResult {
  const byId = new Map(draft.flows.map((node) => [node.id, node]));
  let scopeIds: string[];
  if (flowId !== undefined) {
    const definition = byId.get(flowId);
    if (!definition || !isFlowDefinition(definition)) {
      throw new McpError("ERR_CONFIG_REF_MISSING", `Flow ${flowId} not found in draft`, { flow_id: flowId });
    }
    if (draft.flow_ids !== undefined && !draft.flow_ids.includes(flowId)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `flow "${flowId}" is outside this draft's flow_ids scope`, {
        flow_id: flowId,
        flow_ids: draft.flow_ids,
      });
    }
    scopeIds = [flowId];
  } else if (draft.flow_ids !== undefined) {
    scopeIds = [...new Set(draft.flow_ids)].filter((id) => {
      const node = byId.get(id);
      return node !== undefined && isFlowDefinition(node);
    });
    scopeIds.sort();
  } else {
    scopeIds = draft.flows
      .filter(isFlowDefinition)
      .map((node) => node.id)
      .sort();
  }

  const selected = new Map<string, NodeRedNode>();
  const addNode = (node: NodeRedNode): void => {
    if (!selected.has(node.id)) selected.set(node.id, node);
  };
  const queue = [...scopeIds];
  const processedFlows = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined || processedFlows.has(id)) continue;
    processedFlows.add(id);
    const definition = byId.get(id);
    if (!definition || !isFlowDefinition(definition)) continue;
    addNode(definition);
    for (const node of draft.flows) {
      if (node.z !== id || node.id === id) continue;
      addNode(node);
      if (node.type.startsWith("subflow:")) {
        const subflowId = node.type.slice("subflow:".length);
        if (!processedFlows.has(subflowId)) queue.push(subflowId);
      }
    }
  }

  const configById = new Map(
    draft.flows.filter((node) => isConfigNode(node)).map((node) => [node.id, node] as const),
  );
  const addedConfigs = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    const snapshot = [...selected.values()];
    for (const [id, config] of configById) {
      if (addedConfigs.has(id)) continue;
      if (snapshot.some((node) => node !== config && nodeReferences(node, id))) {
        addedConfigs.add(id);
        addNode(config);
        grew = true;
      }
    }
  }

  const flows = [...selected.values()]
    .map((node) => redactSecrets(deepStripCredentials(node)) as NodeRedNode)
    .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));

  return {
    draft_id: draft.draft_id,
    flow_ids: scopeIds,
    count: flows.length,
    flows,
  };
}
