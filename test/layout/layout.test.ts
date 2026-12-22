import { describe, expect, it } from "vitest";
import type { Draft } from "../../src/draft/types.js";
import {
  GRID,
  GROUP_PADDING,
  NODE_HEIGHT,
  NODE_WIDTH,
  layoutDraft,
  layoutFlows,
  nodeRect,
} from "../../src/layout/layout.js";
import type { NodeRedNode } from "../../src/nodered/types.js";

function makeNode(
  id: string,
  type: string,
  z?: string,
  x?: number,
  y?: number,
  w?: number,
  h?: number,
  wires?: string[][],
): NodeRedNode {
  const node: NodeRedNode = { id, type };
  if (z !== undefined) node.z = z;
  if (x !== undefined) node.x = x;
  if (y !== undefined) node.y = y;
  if (w !== undefined) node.w = w;
  if (h !== undefined) node.h = h;
  if (wires !== undefined) node.wires = wires;
  return node;
}

function flowTab(id: string, extra: Record<string, unknown> = {}): NodeRedNode {
  return { id, type: "tab", label: id, ...extra };
}

function connect(from: NodeRedNode, ...targets: string[]): void {
  const wires = Array.isArray(from.wires) ? (from.wires as string[][]) : [];
  wires.push(targets);
  from.wires = wires;
}

function nodeOf(flows: NodeRedNode[], id: string): NodeRedNode {
  const node = flows.find((candidate) => candidate.id === id);
  if (!node) throw new Error(`missing node ${id}`);
  return node;
}

function rectsOverlap(a: NodeRedNode, b: NodeRedNode): boolean {
  const ra = nodeRect(a);
  const rb = nodeRect(b);
  return ra.x < rb.x + rb.w && ra.x + ra.w > rb.x && ra.y < rb.y + rb.h && ra.y + ra.h > rb.y;
}

function expectNoOverlaps(nodes: NodeRedNode[]): void {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      expect(rectsOverlap(nodes[i], nodes[j]), `${nodes[i].id} overlaps ${nodes[j].id}`).toBe(false);
    }
  }
}

function expectGrid(node: NodeRedNode): void {
  expect(typeof node.x).toBe("number");
  expect(typeof node.y).toBe("number");
  expect((node.x as number) % GRID).toBe(0);
  expect((node.y as number) % GRID).toBe(0);
}

function membersOf(flows: NodeRedNode[], z: string): NodeRedNode[] {
  return flows.filter((node) => node.z === z);
}

describe("layoutFlows layout behavior", () => {
  it("places a linear chain of new nodes left to right on grid without overlaps", () => {
    const tab = flowTab("tab1");
    const a = makeNode("a", "inject", "tab1");
    const b = makeNode("b", "function", "tab1");
    const c = makeNode("c", "debug", "tab1");
    connect(a, "b");
    connect(b, "c");

    const result = layoutFlows([tab, a, b, c]);
    const placed = [nodeOf(result.flows, "a"), nodeOf(result.flows, "b"), nodeOf(result.flows, "c")];
    for (const node of placed) expectGrid(node);
    expect(placed[0].x as number).toBeLessThan(placed[1].x as number);
    expect(placed[1].x as number).toBeLessThan(placed[2].x as number);
    expectNoOverlaps(placed);
    expect(result.placed_node_ids).toEqual(expect.arrayContaining(["a", "b", "c"]));
    expect(result.untouched_node_ids).toEqual([]);
  });

  it("places a branch diamond with increasing x across layers and no overlaps", () => {
    const tab = flowTab("tab1");
    const source = makeNode("source", "inject", "tab1");
    const b1 = makeNode("b1", "function", "tab1");
    const b2 = makeNode("b2", "function", "tab1");
    const b3 = makeNode("b3", "function", "tab1");
    const merge = makeNode("merge", "debug", "tab1");
    connect(source, "b1", "b2", "b3");
    connect(b1, "merge");
    connect(b2, "merge");
    connect(b3, "merge");

    const result = layoutFlows([tab, source, b1, b2, b3, merge]);
    const src = nodeOf(result.flows, "source");
    const mergeNode = nodeOf(result.flows, "merge");
    const branches = ["b1", "b2", "b3"].map((id) => nodeOf(result.flows, id));
    const all = [src, ...branches, mergeNode];
    for (const node of all) expectGrid(node);
    for (const branch of branches) {
      expect(src.x as number).toBeLessThan(branch.x as number);
      expect(branch.x as number).toBeLessThan(mergeNode.x as number);
    }
    expectNoOverlaps(all);
  });

  it("lays out a 30-node mixed fixture with branches and disconnected nodes", () => {
    const tab = flowTab("tab1");
    const nodes: NodeRedNode[] = [];
    for (let i = 0; i < 30; i++) nodes.push(makeNode(`n${i}`, "function", "tab1"));
    connect(nodes[0], "n1", "n2", "n3");
    connect(nodes[1], "n4", "n5");
    connect(nodes[2], "n6");
    connect(nodes[3], "n7", "n8");
    connect(nodes[4], "n9");
    connect(nodes[5], "n9");
    connect(nodes[6], "n10");
    connect(nodes[7], "n10");
    connect(nodes[8], "n10");
    connect(nodes[9], "n11", "n12");
    connect(nodes[10], "n13");

    const result = layoutFlows([tab, ...nodes]);
    const placed = membersOf(result.flows, "tab1");
    expect(placed).toHaveLength(30);
    for (const node of placed) expectGrid(node);
    expectNoOverlaps(placed);
    expect(result.placed_node_ids).toHaveLength(30);
    expect(result.untouched_node_ids).toEqual([]);
  });

  it("preserves untouched nodes byte-identically and anchors new nodes after existing predecessors", () => {
    const tab = flowTab("tab1");
    const offGrid = makeNode("off", "inject", "tab1", 37, 53);
    const pred = makeNode("pred", "function", "tab1", 500, 100);
    const fresh = makeNode("fresh", "debug", "tab1");
    connect(pred, "fresh");

    const flows = [tab, offGrid, pred, fresh];
    const before = new Map(flows.map((node) => [node.id, JSON.stringify(node)]));
    const result = layoutFlows(flows);

    const placedFresh = nodeOf(result.flows, "fresh");
    expectGrid(placedFresh);
    expect(placedFresh.x as number).toBeGreaterThanOrEqual(500 + 220);
    expect(JSON.stringify(nodeOf(result.flows, "off"))).toBe(before.get("off"));
    expect(JSON.stringify(nodeOf(result.flows, "pred"))).toBe(before.get("pred"));
    expect(result.untouched_node_ids).toEqual(expect.arrayContaining(["off", "pred"]));
    expect(result.placed_node_ids).toContain("fresh");
    expectNoOverlaps(membersOf(result.flows, "tab1"));
  });

  it("moves only explicitly touched nodes, while relayout_all lays out everything", () => {
    const tab = flowTab("tab1");
    const offGrid = makeNode("off", "inject", "tab1", 37, 53);
    const gridNode = makeNode("grid", "debug", "tab1", 500, 100);
    const flows = [tab, offGrid, gridNode];
    const before = new Map(flows.map((node) => [node.id, JSON.stringify(node)]));

    const touched = layoutFlows(flows, { touched_node_ids: ["off"] });
    expectGrid(nodeOf(touched.flows, "off"));
    expect(JSON.stringify(nodeOf(touched.flows, "grid"))).toBe(before.get("grid"));
    expect(touched.placed_node_ids).toEqual(["off"]);
    expect(touched.untouched_node_ids).toEqual(["grid"]);

    const all = layoutFlows(flows, { relayout_all: true });
    expect(all.placed_node_ids).toEqual(expect.arrayContaining(["off", "grid"]));
    expect(all.untouched_node_ids).toEqual([]);
    expectGrid(nodeOf(all.flows, "off"));
    expectGrid(nodeOf(all.flows, "grid"));
  });

  it("recomputes groups around placed members and leaves untouched groups unchanged", () => {
    const tab = flowTab("tab1");
    const a = makeNode("a", "inject", "tab1");
    const b = makeNode("b", "debug", "tab1");
    const groupNew = makeNode("groupNew", "group", "tab1");
    groupNew.nodes = ["a", "b"];
    const result = layoutFlows([tab, a, b, groupNew]);
    const recomputed = nodeOf(result.flows, "groupNew");
    for (const key of ["x", "y", "w", "h"]) {
      expect((recomputed[key] as number) % GRID).toBe(0);
    }
    expect(result.recomputed_group_ids).toContain("groupNew");
    for (const memberId of ["a", "b"]) {
      const r = nodeRect(nodeOf(result.flows, memberId));
      expect(recomputed.x as number).toBeLessThanOrEqual(r.x - GROUP_PADDING);
      expect(recomputed.y as number).toBeLessThanOrEqual(r.y - GROUP_PADDING);
      expect((recomputed.x as number) + (recomputed.w as number)).toBeGreaterThanOrEqual(
        r.x + r.w + GROUP_PADDING,
      );
      expect((recomputed.y as number) + (recomputed.h as number)).toBeGreaterThanOrEqual(
        r.y + r.h + GROUP_PADDING,
      );
    }

    const tab2 = flowTab("tab2");
    const oldA = makeNode("oldA", "inject", "tab2", 100, 100);
    const oldB = makeNode("oldB", "debug", "tab2", 420, 220);
    const oldGroup = makeNode("oldGroup", "group", "tab2", 80, 80, 560, 220);
    oldGroup.nodes = ["oldA", "oldB"];
    const oldFlows = [tab2, oldA, oldB, oldGroup];
    const oldBefore = new Map(oldFlows.map((node) => [node.id, JSON.stringify(node)]));
    const untouchedResult = layoutFlows(oldFlows);
    expect(JSON.stringify(nodeOf(untouchedResult.flows, "oldGroup"))).toBe(oldBefore.get("oldGroup"));
    expect(JSON.stringify(nodeOf(untouchedResult.flows, "oldA"))).toBe(oldBefore.get("oldA"));
    expect(untouchedResult.recomputed_group_ids).toEqual([]);
  });

  it("terminates on cycles and produces deterministic grid-snapped output", () => {
    const makeFlows = () => {
      const tab = flowTab("tab1");
      const a = makeNode("a", "function", "tab1");
      const b = makeNode("b", "function", "tab1");
      const c = makeNode("c", "function", "tab1");
      connect(a, "b");
      connect(b, "c");
      connect(c, "a");
      return [tab, a, b, c];
    };
    const first = layoutFlows(makeFlows());
    const second = layoutFlows(makeFlows());
    expect(first).toEqual(second);
    const placed = ["a", "b", "c"].map((id) => nodeOf(first.flows, id));
    for (const node of placed) expectGrid(node);
    expectNoOverlaps(placed);
    expect(first.placed_node_ids).toHaveLength(3);
  });

  it("places disconnected components and isolated nodes at distinct grid positions", () => {
    const tab = flowTab("tab1");
    const a1 = makeNode("a1", "inject", "tab1");
    const a2 = makeNode("a2", "debug", "tab1");
    connect(a1, "a2");
    const b1 = makeNode("b1", "inject", "tab1");
    const b2 = makeNode("b2", "debug", "tab1");
    connect(b1, "b2");
    const isolated = makeNode("iso", "comment", "tab1");
    const flows = [tab, a1, a2, b1, b2, isolated];

    const result = layoutFlows(flows);
    const placed = membersOf(result.flows, "tab1");
    for (const node of placed) expectGrid(node);
    expectNoOverlaps(placed);
    const iso = nodeOf(result.flows, "iso");
    const b1Node = nodeOf(result.flows, "b1");
    expect(iso.y === b1Node.y && iso.x === b1Node.x).toBe(false);
  });

  it("ignores config nodes and flow definitions, lays out subflow members, and honors flow_id", () => {
    const tab1 = flowTab("tab1", { x: 33, y: 44 });
    const tab2 = flowTab("tab2");
    const subflow = makeNode("sf1", "subflow", undefined, 55, 66);
    const config = makeNode("cfg1", "mqtt-broker");
    const t1Node = makeNode("t1", "function", "tab1");
    const t2Node = makeNode("t2", "function", "tab2");
    const sfMember = makeNode("sfm", "function", "sf1");
    const flows = [tab1, tab2, subflow, config, t1Node, t2Node, sfMember];

    const before = new Map(flows.map((node) => [node.id, JSON.stringify(node)]));
    const onlyTab1 = layoutFlows(flows, { flow_id: "tab1" });
    expect(onlyTab1.processed_flow_ids).toEqual(["tab1"]);
    expectGrid(nodeOf(onlyTab1.flows, "t1"));
    expect(nodeOf(onlyTab1.flows, "t2").x).toBeUndefined();
    expect(nodeOf(onlyTab1.flows, "sfm").x).toBeUndefined();
    expect(JSON.stringify(nodeOf(onlyTab1.flows, "cfg1"))).toBe(before.get("cfg1"));
    expect(nodeOf(onlyTab1.flows, "cfg1").x).toBeUndefined();
    expect(JSON.stringify(nodeOf(onlyTab1.flows, "tab1"))).toBe(before.get("tab1"));
    expect(JSON.stringify(nodeOf(onlyTab1.flows, "sf1"))).toBe(before.get("sf1"));

    const all = layoutFlows(flows);
    expect(all.processed_flow_ids).toEqual(expect.arrayContaining(["tab1", "tab2", "sf1"]));
    expectGrid(nodeOf(all.flows, "t1"));
    expectGrid(nodeOf(all.flows, "t2"));
    expectGrid(nodeOf(all.flows, "sfm"));
    expect(JSON.stringify(nodeOf(all.flows, "cfg1"))).toBe(before.get("cfg1"));
    expect(nodeOf(all.flows, "cfg1").x).toBeUndefined();
    expect(JSON.stringify(nodeOf(all.flows, "tab2"))).toBe(before.get("tab2"));
    expect(JSON.stringify(nodeOf(all.flows, "sf1"))).toBe(before.get("sf1"));
    expect(nodeOf(all.flows, "t1").x).toBe(nodeOf(all.flows, "t2").x);
  });

  it("treats comments as obstacles and lays out comments without coordinates", () => {
    const tab = flowTab("tab1");
    const comment = makeNode("comment", "comment", "tab1", 100, 100, NODE_WIDTH, NODE_HEIGHT);
    const fresh = makeNode("fresh", "debug", "tab1");
    const result = layoutFlows([tab, comment, fresh]);
    const freshNode = nodeOf(result.flows, "fresh");
    expectGrid(freshNode);
    expect(rectsOverlap(freshNode, comment)).toBe(false);
    expect(JSON.stringify(nodeOf(result.flows, "comment"))).toBe(JSON.stringify(comment));

    const tab2 = flowTab("tab2");
    const coordlessComment = makeNode("note", "comment", "tab2");
    const result2 = layoutFlows([tab2, coordlessComment]);
    const placedComment = nodeOf(result2.flows, "note");
    expectGrid(placedComment);
    expect(result2.placed_node_ids).toContain("note");
  });

  it("does not mutate input and is deterministic across runs", () => {
    const tab = flowTab("tab1");
    const a = makeNode("a", "inject", "tab1");
    const b = makeNode("b", "function", "tab1");
    connect(a, "b");
    const flows = [tab, a, b];
    const before = JSON.stringify(flows);

    const first = layoutFlows(flows);
    const second = layoutFlows(flows);
    expect(JSON.stringify(flows)).toBe(before);
    expect(first.flows).not.toBe(flows);
    expect(first).toEqual(second);
    expect(first.flows).toEqual(second.flows);
  });

  it("layoutDraft wraps draft flows without mutating the draft", () => {
    const flows = [flowTab("tab1"), makeNode("fresh", "debug", "tab1")];
    const draft: Draft = {
      draft_id: "draft1",
      owner: { client: "author", tier: "stage" },
      base_rev: "rev1",
      created_at: "2024-01-01T00:00:00.000Z",
      expires_at: "2024-01-02T00:00:00.000Z",
      flows,
      seq: 0,
      ops: [],
      refs: {},
    };
    const before = JSON.stringify(draft);

    const result = layoutDraft(draft);
    expect(JSON.stringify(draft)).toBe(before);
    expect(result.flows).not.toBe(draft.flows);
    expectGrid(nodeOf(result.flows, "fresh"));
    expect(result.placed_node_ids).toContain("fresh");
    expect(nodeOf(draft.flows, "fresh").x).toBeUndefined();
  });
});
