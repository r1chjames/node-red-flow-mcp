import { isProtectedFlowNode, protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import { nodeReferencesId } from "../references.js";
import type { NodeRedNode } from "../nodered/types.js";
import type {
  BlastRadius,
  DraftInput,
  ProtectedFlowSpec,
  SchemaSource,
  SubflowFanout,
  ValidateOptions,
} from "./types.js";
import type { NodeSchemaLike } from "./types.js";

/** Config node types recognised without a palette schema (Node-RED core configs). */
export const KNOWN_CONFIG_TYPES = new Set([
  "mqtt-broker",
  "tls-config",
  "server",
  "http-proxy",
  "http-in",
  "websocket-listener",
  "websocket-client",
  "dns",
  "ui-config",
]);

export function schemaLookup(
  schemas: SchemaSource | undefined,
): (type: string) => NodeSchemaLike | undefined {
  if (!schemas) return () => undefined;
  if (typeof schemas === "function") return schemas;
  if (schemas instanceof Map) return (type) => schemas.get(type);
  if (Array.isArray(schemas)) {
    const byType = new Map(schemas.map((s) => [s.type ?? "", s]));
    return (type) => byType.get(type);
  }
  if ("get" in schemas && typeof schemas.get === "function") {
    const getter = schemas as { get(type: string): NodeSchemaLike | undefined };
    return (type) => getter.get(type);
  }
  const record = schemas as Record<string, NodeSchemaLike>;
  return (type) => record[type];
}

export function isConfigNode(node: NodeRedNode, schema: NodeSchemaLike | undefined): boolean {
  if (node.type === "tab" || node.type === "subflow") return false;
  if (schema?.category === "config") return true;
  if (KNOWN_CONFIG_TYPES.has(node.type)) return true;
  return false;
}

export function isStructuralNode(type: string): boolean {
  return type === "tab" || type === "subflow" || type === "group" || type === "comment";
}

function protectedValues(spec: ProtectedFlowSpec | undefined): Set<string> {
  if (!spec) return new Set<string>();
  if (typeof spec === "object" && spec !== null && !(Symbol.iterator in spec)) {
    const s = spec as { ids?: Iterable<string>; labels?: Iterable<string> };
    return new Set([...(s.ids ?? []), ...(s.labels ?? [])]);
  }
  return new Set(spec as Iterable<string>);
}

/**
 * True for a tab/subflow flagged protected in Node-RED, or listed in the #31 allowlist
 * (options.protectedFlows, or NODE_RED_PROTECTED_FLOWS / NODE_RED_PROTECTED_FLOWS_FILE).
 */
export function isProtectedTab(tab: NodeRedNode, options: ValidateOptions): boolean {
  const spec = options.protectedFlows ?? protectedFlowsFromEnv();
  return isProtectedFlowNode(tab, protectedValues(spec));
}

function nodeSignature(node: NodeRedNode | undefined): string {
  if (!node) return "";
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(node).sort()) sorted[key] = node[key];
  return JSON.stringify(sorted);
}

function baseDiffIds(base: NodeRedNode[], draft: NodeRedNode[]): string[] {
  const baseById = new Map(base.map((n) => [n.id, n]));
  const draftById = new Map(draft.map((n) => [n.id, n]));
  const ids = new Set<string>();
  for (const [id, node] of draftById) {
    const old = baseById.get(id);
    if (!old || nodeSignature(old) !== nodeSignature(node)) ids.add(id);
  }
  for (const id of baseById.keys()) {
    if (!draftById.has(id)) ids.add(id);
  }
  return [...ids];
}

export function computeBlastRadius(draft: DraftInput, options: ValidateOptions = {}): BlastRadius {
  const flows = draft.flows;
  const base = options.base_flows ?? [];
  const byId = new Map(flows.map((n) => [n.id, n]));
  const baseById = new Map(base.map((n) => [n.id, n]));
  const lookup = schemaLookup(options.schemas);

  const touched = new Set<string>();
  for (const op of draft.ops ?? []) {
    for (const id of op.touched ?? []) touched.add(id);
  }
  for (const id of options.touched ?? []) touched.add(id);
  if (options.base_flows) {
    for (const id of baseDiffIds(base, flows)) touched.add(id);
  }
  const touched_node_ids = [...touched].sort();

  const tabs = new Map<string, NodeRedNode>();
  const subflowDefs = new Map<string, NodeRedNode>();
  for (const node of flows) {
    if (node.type === "tab") tabs.set(node.id, node);
    if (node.type === "subflow") subflowDefs.set(node.id, node);
  }

  const touchedTabIds = new Set<string>();
  const touchedSubflowDefs = new Set<string>();
  const touchedConfig = { value: false };
  let parentChanged = false;
  let memberOfSubflow = false;
  let directTabTouched = false;

  for (const node of flows) {
    if (node.type === "tab" && touched.has(node.id)) touchedTabIds.add(node.id);
    if (node.type === "subflow" && touched.has(node.id)) touchedSubflowDefs.add(node.id);
  }

  const inspectNode = (id: string, node: NodeRedNode | undefined) => {
    if (!node) return;
    if (node.type === "tab" && touched.has(id)) {
      directTabTouched = true;
      touchedTabIds.add(id);
    }
    if (node.type === "subflow" && touched.has(id)) touchedSubflowDefs.add(id);
    const schema = lookup(node.type);
    if (isConfigNode(node, schema)) touchedConfig.value = true;
    if (node.z) {
      const parent = byId.get(node.z) ?? baseById.get(node.z);
      if (parent?.type === "tab") touchedTabIds.add(node.z);
      if (parent?.type === "subflow") {
        touchedSubflowDefs.add(node.z);
        memberOfSubflow = true;
      }
    }
  };

  for (const id of touched_node_ids) {
    inspectNode(id, byId.get(id));
    inspectNode(id, baseById.get(id));
    const cur = byId.get(id);
    const old = baseById.get(id);
    if (cur && old && cur.z !== old.z) parentChanged = true;
  }

  const pending: string[] = [];
  const resolvedConfigs = new Set<string>();
  for (const id of touched_node_ids) {
    const node = byId.get(id) ?? baseById.get(id);
    if (node && isConfigNode(node, lookup(node.type))) {
      resolvedConfigs.add(id);
      pending.push(id);
    }
  }
  while (pending.length > 0) {
    const targetId = pending.shift() as string;
    for (const node of [...flows, ...base]) {
      if (node.id === targetId) continue;
      if (isStructuralNode(node.type)) continue;
      if (!nodeReferencesId(node, targetId)) continue;
      const parentId = typeof node.z === "string" && node.z !== "" ? node.z : undefined;
      if (parentId) {
        const parent = byId.get(parentId) ?? baseById.get(parentId);
        if (parent?.type === "tab") {
          touchedTabIds.add(parentId);
        } else if (parent?.type === "subflow") {
          touchedSubflowDefs.add(parentId);
          memberOfSubflow = true;
        }
      }
      if (!resolvedConfigs.has(node.id)) {
        const candidate = byId.get(node.id) ?? baseById.get(node.id) ?? node;
        if (isConfigNode(candidate, lookup(candidate.type))) {
          resolvedConfigs.add(node.id);
          pending.push(node.id);
        }
      }
    }
  }

  const touched_tabs = [...touchedTabIds]
    .map((id) => {
      const tab = tabs.get(id) ?? baseById.get(id);
      const label = tab && typeof tab.label === "string" ? tab.label : undefined;
      return { id, ...(label !== undefined ? { label } : {}) };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const touched_tab_ids = touched_tabs.map((t) => t.id);
  const touched_tab_labels = touched_tabs.map((t) => t.label).filter((l): l is string => Boolean(l));

  const restart_scope: BlastRadius["restart_scope"] = touchedConfig.value
    ? "full"
    : directTabTouched || touchedSubflowDefs.size > 0 || memberOfSubflow || parentChanged
      ? "flows"
      : "nodes";

  const subflow_fanout: SubflowFanout[] = [];
  for (const defId of [...touchedSubflowDefs].sort()) {
    const def = subflowDefs.get(defId) ?? baseById.get(defId);
    const label = def && typeof def.label === "string" ? def.label : undefined;
    const instances: SubflowFanout["instances"] = [];
    const tabIds = new Set<string>();
    for (const node of flows) {
      if (node.type !== `subflow:${defId}`) continue;
      const z = typeof node.z === "string" ? node.z : "";
      const tab = tabs.get(z);
      const tabLabel = tab && typeof tab.label === "string" ? tab.label : undefined;
      instances.push({ id: node.id, z, ...(tabLabel !== undefined ? { tab_label: tabLabel } : {}) });
      if (z && tabs.has(z)) tabIds.add(z);
    }
    instances.sort((a, b) => a.id.localeCompare(b.id));
    const fanoutTabs = [...tabIds].sort().map((id) => {
      const label2 = tabs.get(id)?.label;
      return { id, ...(typeof label2 === "string" ? { label: label2 } : {}) };
    });
    subflow_fanout.push({
      subflow_id: defId,
      ...(label !== undefined ? { subflow_label: label } : {}),
      instances,
      tabs: fanoutTabs,
    });
  }

  const protectedTabIds = new Set<string>();
  // Protected if either the draft or the live definition is: a draft rename or a
  // cleared protected flag must not drop protection from a protected flow.
  const isProtectedEither = (id: string): boolean => {
    const draftNode = tabs.get(id) ?? subflowDefs.get(id);
    const baseNode = baseById.get(id);
    return Boolean(
      (draftNode && isProtectedTab(draftNode, options)) || (baseNode && isProtectedTab(baseNode, options)),
    );
  };
  for (const id of touchedTabIds) {
    if (isProtectedEither(id)) protectedTabIds.add(id);
  }
  for (const id of touchedSubflowDefs) {
    if (isProtectedEither(id)) protectedTabIds.add(id);
  }
  // Fan-out tabs and removed base tabs count as protected even when untouched.
  for (const fanout of subflow_fanout) {
    for (const tab of fanout.tabs) {
      if (isProtectedEither(tab.id)) protectedTabIds.add(tab.id);
    }
  }
  for (const node of flows) {
    if (node.type !== "tab") continue;
    const isFanoutTab = subflow_fanout.some((f) => f.tabs.some((t) => t.id === node.id));
    if (isFanoutTab && isProtectedEither(node.id)) protectedTabIds.add(node.id);
  }
  const protected_tabs = [...protectedTabIds].sort();

  return {
    touched_node_ids,
    touched_tab_ids,
    touched_tabs,
    touched_tab_labels,
    restart_scope,
    subflow_fanout,
    protected_flow: protected_tabs.length > 0,
    protected_tabs,
  };
}
