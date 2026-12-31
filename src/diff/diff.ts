import { createHash } from "node:crypto";
import type { NodeRedNode } from "../nodered/types.js";
import { canonicalJson } from "../chit/client.js";
import { redactSecrets, redactString } from "../sensitive.js";
import { unifiedDiff } from "./unified.js";

export const CONFIG_FLOW_ID = "__config__";
const CODE_BODY_FIELDS = new Set(["func", "initialize", "finalize", "template"]);

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
  diff?: string;
}

export interface NodeDiff {
  id: string;
  type: string;
  name?: string;
  fields?: FieldChange[];
  node?: NodeRedNode;
}

export interface FlowDiff {
  flow_id: string;
  label: string;
  type: string;
  added: NodeDiff[];
  modified: NodeDiff[];
  removed: NodeDiff[];
  lines: string[];
  changed: boolean;
}

export interface DraftDiff {
  base_rev: string;
  changed: boolean;
  totals: { added: number; modified: number; removed: number };
  flows: FlowDiff[];
}

/** Deep-removes every `credentials` property, wherever it sits in the payload. */
export function deepStripCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => deepStripCredentials(item));
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "credentials") continue;
      copy[key] = deepStripCredentials(entry);
    }
    return copy;
  }
  return value;
}

export function stripCredentialValues(flows: NodeRedNode[]): NodeRedNode[] {
  return deepStripCredentials(flows) as NodeRedNode[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainRecord(a)) {
    if (!isPlainRecord(b)) return false;
    const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
    const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function credentialRecord(node: NodeRedNode | undefined): Record<string, unknown> {
  const credentials = node?.credentials;
  if (typeof credentials !== "object" || credentials === null || Array.isArray(credentials)) return {};
  return credentials as Record<string, unknown>;
}

/** Mirrors inspect's credentials_set rule: reports set/unset, never the value. */
function isUnsetCredential(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

function credentialFieldChanges(
  liveNode: NodeRedNode | undefined,
  draftNode: NodeRedNode | undefined,
): FieldChange[] {
  const live = credentialRecord(liveNode);
  const draft = credentialRecord(draftNode);
  const keys = [...new Set([...Object.keys(live), ...Object.keys(draft)])].sort();
  const fields: FieldChange[] = [];
  for (const key of keys) {
    const before = live[key];
    const after = draft[key];
    if (deepEqual(before, after)) continue;
    fields.push({
      field: `credentials.${key}`,
      before: isUnsetCredential(before) ? "unset" : "set",
      after: isUnsetCredential(after) ? "unset" : "set",
    });
  }
  return fields;
}

function credentialValueDigest(nodeId: string, key: string, value: unknown): string {
  return createHash("sha256")
    .update(`${nodeId}\0${key}\0${canonicalJson(value)}`, "utf8")
    .digest("hex");
}

/**
 * Keyed sha256 digest of every credential difference between live and draft flows,
 * binding approvals to credential changes without exposing, logging or persisting values.
 */
export function credentialChangeDigest(liveFlows: NodeRedNode[], draftFlows: NodeRedNode[]): string {
  const liveById = new Map(liveFlows.map((node) => [node.id, node]));
  const draftById = new Map(draftFlows.map((node) => [node.id, node]));
  const ids = [...new Set([...liveById.keys(), ...draftById.keys()])].sort();
  const entries: string[] = [];
  for (const id of ids) {
    const live = credentialRecord(liveById.get(id));
    const draft = credentialRecord(draftById.get(id));
    const keys = [...new Set([...Object.keys(live), ...Object.keys(draft)])].sort();
    for (const key of keys) {
      const before = live[key];
      const after = draft[key];
      if (deepEqual(before, after)) continue;
      const beforeDigest = before === undefined ? "-" : credentialValueDigest(id, key, before);
      const afterDigest = after === undefined ? "-" : credentialValueDigest(id, key, after);
      entries.push(`${id}\0${key}\0${beforeDigest}\0${afterDigest}`);
    }
  }
  return createHash("sha256").update(entries.join("\n"), "utf8").digest("hex");
}

function cloneValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export function flowKeyOf(node: NodeRedNode): string {
  if (node.type === "tab" || node.type === "subflow") return node.id;
  if (typeof node.z === "string" && node.z !== "") return node.z;
  return CONFIG_FLOW_ID;
}

function nodeName(node: NodeRedNode): string | undefined {
  if (typeof node.name === "string" && node.name !== "") return node.name;
  if (typeof node.label === "string" && node.label !== "") return node.label;
  return undefined;
}

function fieldChanges(liveNode: NodeRedNode, draftNode: NodeRedNode, redact: boolean): FieldChange[] {
  const keys = new Set([...Object.keys(liveNode), ...Object.keys(draftNode)]);
  const fields: FieldChange[] = [];
  for (const key of [...keys].sort()) {
    if (key === "credentials") continue;
    const before = liveNode[key];
    const after = draftNode[key];
    if (deepEqual(before, after)) continue;
    const change: FieldChange = {
      field: key,
      before: redact ? redactSecrets(cloneValue(before), key) : cloneValue(before),
      after: redact ? redactSecrets(cloneValue(after), key) : cloneValue(after),
    };
    if (CODE_BODY_FIELDS.has(key) && typeof before === "string" && typeof after === "string") {
      // Diff the real bodies, then redact the rendered text so secrets never reach output
      // while the code change itself stays visible.
      const diff = unifiedDiff(before, after, {
        fromLabel: `${draftNode.id}.${key} (live)`,
        toLabel: `${draftNode.id}.${key} (draft)`,
      });
      change.diff = redact ? redactString(diff) : diff;
    }
    fields.push(change);
  }
  return fields;
}

function flowSortKey(flow: FlowDiff): string {
  return flow.flow_id === CONFIG_FLOW_ID ? `\uffff${flow.flow_id}` : flow.flow_id;
}

/**
 * Computes a deterministic node/field diff between live flows and draft flows.
 * Both sides are credential-stripped before comparison so secrets never reach the output.
 */
export function computeDraftDiff(
  liveFlows: NodeRedNode[],
  draftFlows: NodeRedNode[],
  baseRev: string,
  options: { redact?: boolean } = {},
): DraftDiff {
  const redact = options.redact !== false;
  const live = stripCredentialValues(liveFlows);
  const draft = stripCredentialValues(draftFlows);
  const rawLiveById = new Map(liveFlows.map((node) => [node.id, node]));
  const rawDraftById = new Map(draftFlows.map((node) => [node.id, node]));
  const liveById = new Map(live.map((node) => [node.id, node]));
  const draftById = new Map(draft.map((node) => [node.id, node]));
  const flowDefs = new Map<string, NodeRedNode>();
  for (const node of [...live, ...draft]) {
    if ((node.type === "tab" || node.type === "subflow") && !flowDefs.has(node.id)) {
      flowDefs.set(node.id, node);
    }
  }
  for (const node of draft) {
    if (node.type === "tab" || node.type === "subflow") flowDefs.set(node.id, node);
  }

  interface Accumulator {
    flow_id: string;
    added: NodeDiff[];
    modified: NodeDiff[];
    removed: NodeDiff[];
  }
  const flows = new Map<string, Accumulator>();
  const accumulatorFor = (flowId: string): Accumulator => {
    let entry = flows.get(flowId);
    if (!entry) {
      entry = { flow_id: flowId, added: [], modified: [], removed: [] };
      flows.set(flowId, entry);
    }
    return entry;
  };

  const allIds = [...new Set([...liveById.keys(), ...draftById.keys()])].sort();
  for (const id of allIds) {
    const liveNode = liveById.get(id);
    const draftNode = draftById.get(id);
    if (liveNode === undefined && draftNode !== undefined) {
      const entry = accumulatorFor(flowKeyOf(draftNode));
      const name = nodeName(draftNode);
      entry.added.push({
        id,
        type: draftNode.type,
        ...(name !== undefined ? { name } : {}),
        node: (redact ? redactSecrets(cloneValue(draftNode)) : cloneValue(draftNode)) as NodeRedNode,
      });
    } else if (liveNode !== undefined && draftNode === undefined) {
      const entry = accumulatorFor(flowKeyOf(liveNode));
      const name = nodeName(liveNode);
      entry.removed.push({
        id,
        type: liveNode.type,
        ...(name !== undefined ? { name } : {}),
        node: (redact ? redactSecrets(cloneValue(liveNode)) : cloneValue(liveNode)) as NodeRedNode,
      });
    } else if (liveNode !== undefined && draftNode !== undefined) {
      const fields = [
        ...fieldChanges(liveNode, draftNode, redact),
        ...credentialFieldChanges(rawLiveById.get(id), rawDraftById.get(id)),
      ];
      if (fields.length === 0) continue;
      const entry = accumulatorFor(flowKeyOf(draftNode));
      const name = nodeName(draftNode);
      entry.modified.push({
        id,
        type: draftNode.type,
        ...(name !== undefined ? { name } : {}),
        fields,
      });
    }
  }

  const resultFlows: FlowDiff[] = [];
  for (const entry of flows.values()) {
    const definition = flowDefs.get(entry.flow_id);
    const isConfig = entry.flow_id === CONFIG_FLOW_ID;
    const label = isConfig
      ? "Global config"
      : definition
        ? (nodeName(definition) ?? entry.flow_id)
        : entry.flow_id;
    const type = isConfig ? "config" : (definition?.type ?? "flow");
    const lines: string[] = [];
    for (const node of entry.added) {
      lines.push(`+ ${node.id} (${node.type})${node.name !== undefined ? ` ${node.name}` : ""}`);
    }
    for (const node of entry.modified) {
      const fields = (node.fields ?? []).map((change) => change.field).join(", ");
      lines.push(`~ ${node.id} (${node.type})${node.name !== undefined ? ` ${node.name}` : ""}: ${fields}`);
    }
    for (const node of entry.removed) {
      lines.push(`- ${node.id} (${node.type})${node.name !== undefined ? ` ${node.name}` : ""}`);
    }
    resultFlows.push({
      flow_id: entry.flow_id,
      label,
      type,
      added: entry.added,
      modified: entry.modified,
      removed: entry.removed,
      lines,
      changed: lines.length > 0,
    });
  }
  resultFlows.sort((a, b) => flowSortKey(a).localeCompare(flowSortKey(b)));

  const totals = { added: 0, modified: 0, removed: 0 };
  for (const flow of resultFlows) {
    totals.added += flow.added.length;
    totals.modified += flow.modified.length;
    totals.removed += flow.removed.length;
  }
  return {
    base_rev: baseRev,
    changed: totals.added + totals.modified + totals.removed > 0,
    totals,
    flows: resultFlows,
  };
}
