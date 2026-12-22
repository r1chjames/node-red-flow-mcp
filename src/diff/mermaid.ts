import type { NodeRedNode } from "../nodered/types.js";
import { computeDraftDiff, CONFIG_FLOW_ID, flowKeyOf, stripCredentialValues } from "./diff.js";

function escapeLabel(text: string): string {
  return text.replace(/"/g, "'").replace(/\r?\n/g, " ").slice(0, 120);
}

function nodeDisplayLabel(node: NodeRedNode): string {
  const name =
    typeof node.name === "string" && node.name !== ""
      ? node.name
      : typeof node.label === "string" && node.label !== ""
        ? node.label
        : "";
  return name ? `${name} (${node.type})` : `${node.id} (${node.type})`;
}

function wiresOf(node: NodeRedNode): string[][] {
  if (!Array.isArray(node.wires)) return [];
  return node.wires.map((port) =>
    Array.isArray(port) ? port.filter((target): target is string => typeof target === "string") : [],
  );
}

function buildRefMap(keys: string[], prefix: string): Map<string, string> {
  const refs = new Map<string, string>();
  const used = new Set<string>();
  for (const key of keys) {
    const base = `${prefix}${key.replace(/[^A-Za-z0-9_]/g, "_")}`;
    let ref = base;
    let suffix = 2;
    while (used.has(ref)) {
      ref = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(ref);
    refs.set(key, ref);
  }
  return refs;
}

/**
 * Renders a deterministic Mermaid flowchart of the draft with one subgraph per tab/subflow,
 * wire edges, and added/modified/removed node classes.
 */
export function renderMermaidFlowchart(liveFlows: NodeRedNode[], draftFlows: NodeRedNode[]): string {
  const live = stripCredentialValues(liveFlows);
  const draft = stripCredentialValues(draftFlows);
  const liveById = new Map(live.map((node) => [node.id, node]));
  const draftById = new Map(draft.map((node) => [node.id, node]));
  const diff = computeDraftDiff(live, draft, "");
  const added = new Set<string>();
  const modified = new Set<string>();
  const removed = new Set<string>();
  for (const flow of diff.flows) {
    for (const node of flow.added) added.add(node.id);
    for (const node of flow.modified) modified.add(node.id);
    for (const node of flow.removed) removed.add(node.id);
  }

  const flowDefs = new Map<string, NodeRedNode>();
  for (const node of [...live, ...draft]) {
    if ((node.type === "tab" || node.type === "subflow") && !flowDefs.has(node.id)) {
      flowDefs.set(node.id, node);
    }
  }
  for (const node of draft) {
    if (node.type === "tab" || node.type === "subflow") flowDefs.set(node.id, node);
  }

  const membership = new Map<string, string[]>();
  const allIds = [...new Set([...liveById.keys(), ...draftById.keys()])].sort();
  for (const id of allIds) {
    const node = draftById.get(id) ?? liveById.get(id);
    if (!node) continue;
    const flowId = flowKeyOf(node);
    const list = membership.get(flowId) ?? [];
    list.push(id);
    membership.set(flowId, list);
  }

  // Deterministic, collision-free Mermaid-safe ids for nodes and subgraphs.
  const refById = buildRefMap(allIds, "n_");
  const refFor = (id: string): string => refById.get(id) ?? `n_${id.replace(/[^A-Za-z0-9_]/g, "_")}`;

  const lines: string[] = ["flowchart LR"];
  const flowIds = [...membership.keys()].filter((flowId) => flowId !== CONFIG_FLOW_ID).sort();
  const configIds = membership.get(CONFIG_FLOW_ID) ?? [];
  const subgraphEntries = [
    ...flowIds.map((id) => ({ key: id, base: id })),
    ...(configIds.length > 0 ? [{ key: CONFIG_FLOW_ID, base: "config" }] : []),
  ];
  const subgraphRefById = new Map<string, string>();
  const usedSubgraphRefs = new Set<string>();
  for (const entry of subgraphEntries) {
    const base = `sg_${entry.base.replace(/[^A-Za-z0-9_]/g, "_")}`;
    let ref = base;
    let suffix = 2;
    while (usedSubgraphRefs.has(ref)) {
      ref = `${base}_${suffix}`;
      suffix += 1;
    }
    usedSubgraphRefs.add(ref);
    subgraphRefById.set(entry.key, ref);
  }
  const emitSubgraph = (subgraphKey: string, label: string, ids: string[]): void => {
    const subgraphId = subgraphRefById.get(subgraphKey) ?? `sg_${subgraphKey.replace(/[^A-Za-z0-9_]/g, "_")}`;
    lines.push(`  subgraph ${subgraphId}["${escapeLabel(label)}"]`);
    for (const id of ids) {
      const node = draftById.get(id) ?? liveById.get(id);
      if (!node) continue;
      lines.push(`    ${refFor(id)}["${escapeLabel(nodeDisplayLabel(node))}"]`);
    }
    lines.push("  end");
  };

  for (const flowId of flowIds) {
    const definition = flowDefs.get(flowId);
    const label = definition
      ? typeof definition.label === "string" && definition.label !== ""
        ? definition.label
        : typeof definition.name === "string" && definition.name !== ""
          ? definition.name
          : flowId
      : flowId;
    emitSubgraph(flowId, label, membership.get(flowId) ?? []);
  }
  if (configIds.length > 0) {
    emitSubgraph(CONFIG_FLOW_ID, "Global config", configIds);
  }

  const edgeSet = new Set<string>();
  const edgeLines: string[] = [];
  for (const id of allIds) {
    if (!refById.has(id)) continue;
    const node = draftById.get(id) ?? liveById.get(id);
    if (!node) continue;
    wiresOf(node).forEach((targets, port) => {
      const sortedTargets = [...new Set(targets)].sort();
      for (const target of sortedTargets) {
        if (!refById.has(target)) continue;
        const key = `${id}|${port}|${target}`;
        if (edgeSet.has(key)) continue;
        edgeSet.add(key);
        const arrow = port > 0 ? `-->|${port}|` : "-->";
        edgeLines.push(`  ${refFor(id)} ${arrow} ${refFor(target)}`);
      }
    });
  }
  edgeLines.sort();
  lines.push(...edgeLines);

  lines.push("  classDef added fill:#c8e6c9,stroke:#2e7d32,color:#111;");
  lines.push("  classDef modified fill:#fff9c4,stroke:#f9a825,color:#111;");
  lines.push("  classDef removed fill:#ffcdd2,stroke:#c62828,color:#111,stroke-dasharray:5 5;");
  for (const id of allIds) {
    if (!refById.has(id)) continue;
    if (added.has(id)) lines.push(`  class ${refFor(id)} added`);
    else if (modified.has(id)) lines.push(`  class ${refFor(id)} modified`);
    else if (removed.has(id)) lines.push(`  class ${refFor(id)} removed`);
  }
  return lines.join("\n");
}
