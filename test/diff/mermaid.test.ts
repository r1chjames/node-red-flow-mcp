import { describe, expect, it } from "vitest";
import { renderMermaidFlowchart } from "../../src/diff/index.js";
import type { NodeRedNode } from "../../src/nodered/types.js";

const live: NodeRedNode[] = [
  { id: "tab_a", type: "tab", label: "Heating" },
  { id: "n_fn", type: "function", z: "tab_a", name: "Calc", func: "return msg;", wires: [["n_dbg"]] },
  { id: "n_dbg", type: "debug", z: "tab_a", name: "Debug", wires: [] },
  { id: "cfg_broker", type: "mqtt-broker", name: "Broker", credentials: { password: "SECRET" } },
];

const draft: NodeRedNode[] = [
  { id: "tab_a", type: "tab", label: "Heating" },
  { id: "n_fn", type: "function", z: "tab_a", name: "Calc", func: "return msg; \n", wires: [["n_new"]] },
  { id: "n_new", type: "debug", z: "tab_a", name: "New debug", wires: [] },
  { id: "cfg_broker", type: "mqtt-broker", name: "Broker", credentials: { password: "SECRET" } },
];

describe("renderMermaidFlowchart", () => {
  it("renders subgraphs, wire edges and added/modified/removed classes", () => {
    const chart = renderMermaidFlowchart(live, draft);
    expect(chart.startsWith("flowchart LR")).toBe(true);
    expect(chart).toContain('subgraph sg_tab_a["Heating"]');
    expect(chart).toContain("n_n_fn");
    expect(chart).toContain("n_n_new");
    expect(chart).toContain("n_n_dbg");
    expect(chart).toContain("n_n_fn --> n_n_new");
    expect(chart).toContain("subgraph sg_config");
    expect(chart).toContain("classDef added");
    expect(chart).toContain("classDef modified");
    expect(chart).toContain("classDef removed");
    expect(chart).toContain("class n_n_new added");
    expect(chart).toContain("class n_n_fn modified");
    expect(chart).toContain("class n_n_dbg removed");
    expect(chart).not.toContain("n_n_fn --> n_n_dbg");
    expect(chart).not.toContain("SECRET");
  });

  it("is deterministic across repeated calls", () => {
    expect(renderMermaidFlowchart(live, draft)).toBe(renderMermaidFlowchart(live, draft));
  });

  it("sanitizes ids with non-mermaid characters and escapes labels", () => {
    const base: NodeRedNode[] = [
      { id: "tab-hot", type: "tab", label: 'Tab "quoted"' },
      { id: "node-1", type: "debug", z: "tab-hot", name: "A", wires: [["node-2"]] },
      { id: "node-2", type: "debug", z: "tab-hot", name: "B", wires: [] },
    ];
    const chart = renderMermaidFlowchart(base, base);
    expect(chart).toContain("subgraph sg_tab_hot[\"Tab 'quoted'\"]");
    expect(chart).toContain("n_node_1 --> n_node_2");
  });

  it("uses collision-free subgraph ids for sanitized tabs and the global config block", () => {
    const flows: NodeRedNode[] = [
      { id: "tab-a", type: "tab", label: "Hyphen" },
      { id: "tab_a", type: "tab", label: "Underscore" },
      { id: "config", type: "tab", label: "Config tab" },
      { id: "n1", type: "debug", z: "tab-a", wires: [] },
      { id: "n2", type: "debug", z: "tab_a", wires: [] },
      { id: "n3", type: "debug", z: "config", wires: [] },
      { id: "cfg_broker", type: "mqtt-broker", name: "Broker" },
    ];
    const chart = renderMermaidFlowchart(flows, flows);
    const subgraphIds = [...chart.matchAll(/subgraph (\S+)\[/g)].map((match) => match[1]);
    expect(subgraphIds).toHaveLength(4);
    expect(new Set(subgraphIds).size).toBe(4);
    expect(chart).toContain('subgraph sg_config["Config tab"]');
    expect(chart).toContain('subgraph sg_config_2["Global config"]');
    expect(chart).toContain('subgraph sg_tab_a["Hyphen"]');
    expect(chart).toContain('subgraph sg_tab_a_2["Underscore"]');
  });
});
