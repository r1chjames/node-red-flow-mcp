import { draftFlowInScope, type Draft } from "../draft/types.js";
import type { NodeRedNode } from "../nodered/types.js";

export const GRID = 20;
export const COLUMN_PITCH = 220;
export const ROW_PITCH = 60;
export const NODE_WIDTH = 200;
export const NODE_HEIGHT = 40;
export const GROUP_PADDING = 20;
export const LAYOUT_ORIGIN_X = 100;
export const LAYOUT_ORIGIN_Y = 100;

export interface NodeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function nodeRect(node: NodeRedNode): NodeRect {
  const w = isFiniteNumber(node.w) && node.w > 0 ? node.w : NODE_WIDTH;
  const h = isFiniteNumber(node.h) && node.h > 0 ? node.h : NODE_HEIGHT;
  const x = isFiniteNumber(node.x) ? node.x : 0;
  const y = isFiniteNumber(node.y) ? node.y : 0;
  return { x, y, w, h };
}

export interface LayoutOptions {
  flow_id?: string;
  relayout_all?: boolean;
  touched_node_ids?: string[];
}

export interface LayoutResult {
  flows: NodeRedNode[];
  placed_node_ids: string[];
  untouched_node_ids: string[];
  recomputed_group_ids: string[];
  processed_flow_ids: string[];
}

function floorGrid(value: number): number {
  return Math.floor(value / GRID) * GRID;
}

function ceilGrid(value: number): number {
  return Math.ceil(value / GRID) * GRID;
}

function hasFiniteCoords(node: NodeRedNode): boolean {
  return isFiniteNumber(node.x) && isFiniteNumber(node.y);
}

function collision(a: NodeRect, b: NodeRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

interface FlowGraph {
  kept: number[][];
  preds: number[][];
  allPreds: number[][];
  rank: number[];
  layerPos: number[];
}

function buildGraph(members: NodeRedNode[], indexById: Map<string, number>): FlowGraph {
  const n = members.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const wires = members[i].wires;
    if (!Array.isArray(wires)) continue;
    const seen = new Set<number>();
    for (const output of wires) {
      if (!Array.isArray(output)) continue;
      for (const target of output) {
        if (typeof target !== "string") continue;
        const j = indexById.get(target);
        if (j === undefined || j === i || seen.has(j)) continue;
        seen.add(j);
        adj[i].push(j);
      }
    }
    adj[i].sort((a, b) => a - b);
  }

  // Deterministic iterative DFS drops back edges, leaving a DAG.
  const color = new Array<number>(n).fill(0);
  const kept: number[][] = Array.from({ length: n }, () => []);
  for (let s = 0; s < n; s++) {
    if (color[s] !== 0) continue;
    color[s] = 1;
    const stack = [{ u: s, i: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.i < adj[frame.u].length) {
        const v = adj[frame.u][frame.i++];
        if (color[v] === 1) continue;
        if (color[v] === 0) {
          kept[frame.u].push(v);
          color[v] = 1;
          stack.push({ u: v, i: 0 });
        } else {
          kept[frame.u].push(v);
        }
      } else {
        color[frame.u] = 2;
        stack.pop();
      }
    }
  }

  const preds: number[][] = Array.from({ length: n }, () => []);
  const allPreds: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Array<number>(n).fill(0);
  for (let u = 0; u < n; u++) {
    for (const v of adj[u]) allPreds[v].push(u);
    for (const v of kept[u]) {
      preds[v].push(u);
      indeg[v]++;
    }
  }

  // Kahn longest-path ranks.
  const rank = new Array<number>(n).fill(0);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) queue.push(i);
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    for (const v of kept[u]) {
      if (rank[u] + 1 > rank[v]) rank[v] = rank[u] + 1;
      indeg[v]--;
      if (indeg[v] === 0) queue.push(v);
    }
  }

  let maxRank = 0;
  for (const r of rank) if (r > maxRank) maxRank = r;
  const layers: number[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (let i = 0; i < n; i++) layers[rank[i]].push(i);

  // Barycenter ordering: 4 alternating forward/back sweeps, stable by original index.
  const pos = new Array<number>(n).fill(0);
  const updatePos = (layer: number[]) => {
    for (let i = 0; i < layer.length; i++) pos[layer[i]] = i;
  };
  for (const layer of layers) updatePos(layer);
  for (let sweep = 0; sweep < 4; sweep++) {
    const forward = sweep % 2 === 0;
    const rankOrder: number[] = [];
    if (forward) {
      for (let r = 0; r <= maxRank; r++) rankOrder.push(r);
    } else {
      for (let r = maxRank; r >= 0; r--) rankOrder.push(r);
    }
    for (const r of rankOrder) {
      const layer = layers[r];
      const bary = new Map<number, number>();
      for (const u of layer) {
        const neighbors = forward
          ? preds[u].filter((p) => rank[p] === r - 1)
          : kept[u].filter((v) => rank[v] === r + 1);
        if (neighbors.length === 0) {
          bary.set(u, pos[u]);
        } else {
          let sum = 0;
          for (const nb of neighbors) sum += pos[nb];
          bary.set(u, sum / neighbors.length);
        }
      }
      layer.sort((a, b) => {
        const diff = (bary.get(a) ?? 0) - (bary.get(b) ?? 0);
        return diff !== 0 ? diff : a - b;
      });
      updatePos(layer);
    }
  }

  return { kept, preds, allPreds, rank, layerPos: pos };
}

function layoutFlow(
  flowId: string,
  cloned: NodeRedNode[],
  options: LayoutOptions,
  result: LayoutResult,
): void {
  const relayoutAll = options.relayout_all === true;
  const explicitTouched = new Set(options.touched_node_ids ?? []);

  const members: NodeRedNode[] = [];
  const groups: NodeRedNode[] = [];
  for (const node of cloned) {
    if (node.z !== flowId) continue;
    if (node.type === "group") groups.push(node);
    else members.push(node);
  }

  const indexById = new Map<string, number>();
  members.forEach((node, i) => indexById.set(node.id, i));

  const touched: boolean[] = members.map(
    (node) => relayoutAll || explicitTouched.has(node.id) || !hasFiniteCoords(node),
  );
  const placedSet = new Set<string>();
  for (let i = 0; i < members.length; i++) {
    if (touched[i]) placedSet.add(members[i].id);
  }
  const untouchedSet = new Set<string>();
  for (let i = 0; i < members.length; i++) {
    if (touched[i]) result.placed_node_ids.push(members[i].id);
    else {
      result.untouched_node_ids.push(members[i].id);
      untouchedSet.add(members[i].id);
    }
  }

  const graph = buildGraph(members, indexById);
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const groupHasGeometry = (group: NodeRedNode): boolean =>
    isFiniteNumber(group.x) && isFiniteNumber(group.y) && isFiniteNumber(group.w) && isFiniteNumber(group.h);
  const groupMemberIdsOf = (group: NodeRedNode): string[] =>
    Array.isArray(group.nodes) ? group.nodes.filter((id): id is string => typeof id === "string") : [];
  const shouldRecomputeGroup = (group: NodeRedNode, seenGroups = new Set<string>()): boolean => {
    if (relayoutAll || explicitTouched.has(group.id) || !groupHasGeometry(group)) return true;
    if (seenGroups.has(group.id)) return false;
    seenGroups.add(group.id);
    return groupMemberIdsOf(group).some((id) => {
      if (placedSet.has(id) || explicitTouched.has(id)) return true;
      const nested = groupById.get(id);
      return nested !== undefined && shouldRecomputeGroup(nested, seenGroups);
    });
  };
  const untouchedGroupRects = groups
    .filter((group) => !shouldRecomputeGroup(group) && groupHasGeometry(group))
    .map((group) => nodeRect(group));

  const placedRects: NodeRect[] = [];
  const untouchedRects: NodeRect[] = [
    ...members.filter((node) => untouchedSet.has(node.id)).map((node) => nodeRect(node)),
    ...untouchedGroupRects,
  ];

  const order: number[] = [];
  for (let i = 0; i < members.length; i++) if (touched[i]) order.push(i);
  order.sort((a, b) => {
    if (graph.rank[a] !== graph.rank[b]) return graph.rank[a] - graph.rank[b];
    if (graph.layerPos[a] !== graph.layerPos[b]) return graph.layerPos[a] - graph.layerPos[b];
    return a - b;
  });
  const processed = new Set<number>();

  for (const i of order) {
    const node = members[i];
    const rect = nodeRect(node);
    let x = LAYOUT_ORIGIN_X + graph.rank[i] * COLUMN_PITCH;
    let maxRight = -Infinity;
    for (const p of graph.allPreds[i]) {
      if (touched[p] && !processed.has(p)) continue;
      const predRect = nodeRect(members[p]);
      const right = predRect.x + predRect.w + GRID;
      if (right > maxRight) maxRight = right;
    }
    if (maxRight !== -Infinity) {
      const anchored = ceilGrid(maxRight);
      if (anchored > x) x = anchored;
    }

    let y = LAYOUT_ORIGIN_Y + graph.layerPos[i] * ROW_PITCH;
    for (;;) {
      const candidate: NodeRect = { x, y, w: rect.w, h: rect.h };
      const collides =
        untouchedRects.some((r) => collision(candidate, r)) ||
        placedRects.some((r) => collision(candidate, r));
      if (!collides) break;
      y += ROW_PITCH;
    }

    node.x = x;
    node.y = y;
    placedRects.push({ x, y, w: rect.w, h: rect.h });
    processed.add(i);
  }

  const orderedGroups: NodeRedNode[] = [];
  const visitedGroups = new Set<string>();
  const visitGroup = (group: NodeRedNode): void => {
    if (visitedGroups.has(group.id)) return;
    visitedGroups.add(group.id);
    for (const id of groupMemberIdsOf(group)) {
      const nested = groupById.get(id);
      if (nested !== undefined) visitGroup(nested);
    }
    orderedGroups.push(group);
  };
  for (const group of groups) visitGroup(group);

  const groupRects: NodeRect[] = [];
  const collectGroupRects = (group: NodeRedNode): NodeRect[] => {
    const rects: NodeRect[] = [];
    for (const id of groupMemberIdsOf(group)) {
      const idx = indexById.get(id);
      if (idx !== undefined) {
        rects.push(nodeRect(members[idx]));
        continue;
      }
      const nested = groupById.get(id);
      if (nested !== undefined && groupHasGeometry(nested)) rects.push(nodeRect(nested));
    }
    return rects;
  };
  const applyGroupRects = (group: NodeRedNode, rects: NodeRect[]): void => {
    let minX = Infinity;
    let minY = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    for (const r of rects) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxRight) maxRight = r.x + r.w;
      if (r.y + r.h > maxBottom) maxBottom = r.y + r.h;
    }
    const gx = floorGrid(minX - GROUP_PADDING);
    const gy = floorGrid(minY - GROUP_PADDING);
    const right = ceilGrid(maxRight + GROUP_PADDING);
    const bottom = ceilGrid(maxBottom + GROUP_PADDING);
    group.x = gx;
    group.y = gy;
    group.w = right - gx;
    group.h = bottom - gy;
    groupRects.push(nodeRect(group));
    result.recomputed_group_ids.push(group.id);
  };
  const allocateDefaultGroup = (group: NodeRedNode): void => {
    const w = ceilGrid(NODE_WIDTH + 2 * GROUP_PADDING);
    const h = ceilGrid(NODE_HEIGHT + 2 * GROUP_PADDING);
    const x = LAYOUT_ORIGIN_X;
    let y = LAYOUT_ORIGIN_Y;
    for (;;) {
      const candidate: NodeRect = { x, y, w, h };
      const collides =
        untouchedRects.some((r) => collision(candidate, r)) ||
        placedRects.some((r) => collision(candidate, r)) ||
        groupRects.some((r) => collision(candidate, r));
      if (!collides) break;
      y += ROW_PITCH;
    }
    group.x = x;
    group.y = y;
    group.w = w;
    group.h = h;
    groupRects.push({ x, y, w, h });
    result.recomputed_group_ids.push(group.id);
  };

  const deferredGroups: NodeRedNode[] = [];
  for (const group of orderedGroups) {
    if (!shouldRecomputeGroup(group)) continue;
    // Wait for nested coordless groups, which get their geometry in the second pass.
    const pendingNested = groupMemberIdsOf(group).some((id) => {
      const nested = groupById.get(id);
      return nested !== undefined && !groupHasGeometry(nested);
    });
    const rects = pendingNested ? [] : collectGroupRects(group);
    if (rects.length > 0) applyGroupRects(group, rects);
    else deferredGroups.push(group);
  }
  for (const group of deferredGroups) {
    const rects = collectGroupRects(group);
    if (rects.length > 0) applyGroupRects(group, rects);
    else if (!groupHasGeometry(group)) allocateDefaultGroup(group);
    else groupRects.push(nodeRect(group));
  }
}

export function layoutFlows(flows: NodeRedNode[], options: LayoutOptions = {}): LayoutResult {
  const cloned = structuredClone(flows);
  const result: LayoutResult = {
    flows: cloned,
    placed_node_ids: [],
    untouched_node_ids: [],
    recomputed_group_ids: [],
    processed_flow_ids: [],
  };

  const flowDefs = cloned.filter(
    (node) =>
      (node.type === "tab" || node.type === "subflow") &&
      (options.flow_id === undefined || node.id === options.flow_id),
  );
  for (const flow of flowDefs) {
    result.processed_flow_ids.push(flow.id);
    layoutFlow(flow.id, cloned, options, result);
  }

  return result;
}

function emptyLayoutResult(flows: NodeRedNode[]): LayoutResult {
  return {
    flows: structuredClone(flows),
    placed_node_ids: [],
    untouched_node_ids: [],
    recomputed_group_ids: [],
    processed_flow_ids: [],
  };
}

export function layoutDraft(draft: Draft, options: LayoutOptions = {}): LayoutResult {
  if (options.flow_id !== undefined) {
    if (!draftFlowInScope(draft, options.flow_id)) return emptyLayoutResult(draft.flows);
    return layoutFlows(draft.flows, options);
  }
  if (draft.flow_ids === undefined) {
    return layoutFlows(draft.flows, options);
  }
  let flows = draft.flows;
  let combined: LayoutResult | undefined;
  for (const flowId of new Set(draft.flow_ids)) {
    if (!draftFlowInScope(draft, flowId)) continue;
    const result = layoutFlows(flows, { ...options, flow_id: flowId });
    flows = result.flows;
    if (combined === undefined) {
      combined = result;
    } else {
      combined.flows = result.flows;
      combined.placed_node_ids.push(...result.placed_node_ids);
      combined.untouched_node_ids.push(...result.untouched_node_ids);
      combined.recomputed_group_ids.push(...result.recomputed_group_ids);
      combined.processed_flow_ids.push(...result.processed_flow_ids);
    }
  }
  return combined ?? emptyLayoutResult(draft.flows);
}
