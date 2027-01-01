import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draftPatch, type PatchOp, type PatchSchemaSource } from "../../src/draft/patch.js";
import { draftRebase } from "../../src/draft/rebase.js";
import { draftBegin, type FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import type { Draft, DraftOpRecord } from "../../src/draft/types.js";
import type { FlowsResponse, NodeRedNode } from "../../src/nodered/types.js";
import type { Tier } from "../../src/tiers.js";

const OWNER = { client: "author", tier: "admin" as const };
const SCHEMAS: PatchSchemaSource = {
  get: async (type) =>
    type === "debug"
      ? { defaults: {}, credentials: [], inputs: 1, outputs: { dynamic: false, count: 0 } }
      : undefined,
};

function baseFlows(): NodeRedNode[] {
  return [
    { id: "tab_1", type: "tab", label: "Main" },
    { id: "n_fn", type: "function", z: "tab_1", name: "Calc", func: "return msg;", outputs: 1, wires: [] },
    { id: "n_dbg", type: "debug", z: "tab_1", name: "Debug", wires: [] },
  ];
}

let tmp: string;
let store: DraftStore;
let live: FlowsResponse;
let now: number;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "draft-rebase-test-"));
  now = 1_700_000_000_000;
  store = new DraftStore({ dir: join(tmp, "drafts"), now: () => now, sweepIntervalMs: 0 });
  live = { rev: "rev-1", flows: baseFlows() };
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

function flowSource(): FlowSource {
  return { getFlows: async () => structuredClone(live) };
}

async function begin(flowIds: string[] = ["tab_1"]): Promise<Draft> {
  const result = await draftBegin({ store, client: flowSource() }, { owner: OWNER, flow_ids: flowIds });
  return store.get(result.draft_id, OWNER.client);
}

async function patch(draft: Draft, ops: PatchOp[], tier: Tier = "stage"): Promise<void> {
  await draftPatch(
    { store },
    {
      draft_id: draft.draft_id,
      ownerClient: OWNER.client,
      callerTier: tier,
      ops,
      schemas: SCHEMAS,
      now: () => now,
    },
  );
}

describe("draft_rebase", () => {
  it("is a no-op when live rev still equals base_rev", async () => {
    const draft = await begin();
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result).toMatchObject({
      ok: true,
      rebased: false,
      base_rev: "rev-1",
      applied_ops: 0,
      conflicts: [],
    });
    expect(store.get(draft.draft_id, OWNER.client).seq).toBe(0);
  });

  it("replays non-conflicting ops against the new live base and persists the result", async () => {
    const draft = await begin();
    const ops: PatchOp[] = [
      { op: "update_node", id: "n_fn", fields: { func: "msg.payload = 1;\nreturn msg;" } },
      { op: "update_node", id: "n_dbg", fields: { name: "Draft Debug" } },
    ];
    await patch(draft, ops);
    expect(draft.ops[0]?.ops).toEqual(ops);

    live = {
      rev: "rev-2",
      flows: [
        ...baseFlows().map((node) => (node.id === "tab_1" ? { ...node, label: "Upstream rename" } : node)),
        { id: "n_extra", type: "debug", z: "tab_1", name: "Upstream added", wires: [] },
      ],
    };
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result).toMatchObject({
      ok: true,
      rebased: true,
      base_rev: "rev-2",
      applied_ops: 2,
      conflicts: [],
    });

    const updated = store.get(draft.draft_id, OWNER.client);
    expect(updated.base_rev).toBe("rev-2");
    expect(updated.flows.find((node) => node.id === "n_extra")?.name).toBe("Upstream added");
    expect(updated.flows.find((node) => node.id === "n_fn")?.func).toBe("msg.payload = 1;\nreturn msg;");
    expect(updated.flows.find((node) => node.id === "n_dbg")?.name).toBe("Draft Debug");
    expect(updated.flows.find((node) => node.id === "tab_1")?.label).toBe("Upstream rename");
    expect(updated.ops).toHaveLength(1);
    expect(updated.ops[0]?.ops).toEqual(ops);

    store.close();
    const reloaded = new DraftStore({ dir: join(tmp, "drafts"), now: () => now, sweepIntervalMs: 0 });
    const recovered = reloaded.get(draft.draft_id, OWNER.client);
    expect(recovered.base_rev).toBe("rev-2");
    expect(recovered.ops[0]?.ops).toEqual(ops);
    reloaded.close();
    store = new DraftStore({ dir: join(tmp, "drafts"), now: () => now, sweepIntervalMs: 0 });
  });

  it("returns a named conflict and leaves the draft untouched when an upstream delete breaks replay", async () => {
    const draft = await begin();
    await patch(draft, [
      { op: "update_node", id: "n_fn", fields: { name: "Draft Calc" } },
      { op: "remove_node", id: "n_dbg", force: true },
    ]);
    const before = structuredClone(store.get(draft.draft_id, OWNER.client));
    const persistedBefore = readFileSync(join(tmp, "drafts", `${draft.draft_id}.json`), "utf8");

    live = {
      rev: "rev-2",
      flows: baseFlows().filter((node) => node.id !== "n_dbg"),
    };
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result.ok).toBe(false);
    expect(result.rebased).toBe(false);
    expect(result.applied_ops).toBe(0);
    expect(result.base_rev).toBe("rev-1");
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({
      op_index: 1,
      op: "remove_node",
      target_id: "n_dbg",
    });
    expect(result.conflicts[0]?.message).toContain("op[1] failed");

    const after = store.get(draft.draft_id, OWNER.client);
    expect(after.base_rev).toBe("rev-1");
    expect(after.seq).toBe(before.seq);
    expect(after.flows).toEqual(before.flows);
    expect(after.ops).toEqual(before.ops);
    expect(readFileSync(join(tmp, "drafts", `${draft.draft_id}.json`), "utf8")).toBe(persistedBefore);
  });

  it("rolls back all records when a later record conflicts (all-or-nothing)", async () => {
    const draft = await begin();
    await patch(draft, [{ op: "update_node", id: "n_fn", fields: { name: "Draft Calc" } }]);
    await patch(draft, [{ op: "update_node", id: "n_dbg", fields: { name: "Draft Debug" } }]);
    const before = structuredClone(store.get(draft.draft_id, OWNER.client));

    live = {
      rev: "rev-2",
      flows: baseFlows().filter((node) => node.id !== "n_dbg"),
    };
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result.ok).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({ op_index: 1, op: "update_node", target_id: "n_dbg" });

    const after = store.get(draft.draft_id, OWNER.client);
    expect(after.base_rev).toBe("rev-1");
    expect(after.flows).toEqual(before.flows);
    expect(after.flows.find((node) => node.id === "n_fn")?.name).toBe("Draft Calc");
    expect(after.flows.find((node) => node.id === "n_dbg")?.name).toBe("Draft Debug");
    expect(after.ops).toEqual(before.ops);
  });

  it("replays remove_tab from a scoped draft without a bogus begin-scope conflict", async () => {
    live = {
      rev: "rev-1",
      flows: [...baseFlows(), { id: "tab_2", type: "tab", label: "Second" }],
    };
    const draft = await begin(["tab_1", "tab_2"]);
    expect(draft.scope_flow_ids).toEqual(["tab_1", "tab_2"]);
    await patch(draft, [{ op: "remove_tab", id: "tab_2", force: true }], "admin");
    expect(draft.flow_ids).toEqual(["tab_1"]);
    expect(draft.scope_flow_ids).toEqual(["tab_1", "tab_2"]);

    live = {
      rev: "rev-2",
      flows: [
        ...baseFlows().map((node) => (node.id === "tab_1" ? { ...node, label: "Upstream rename" } : node)),
        { id: "tab_2", type: "tab", label: "Second" },
        { id: "n_extra", type: "debug", z: "tab_1", wires: [] },
      ],
    };
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result).toMatchObject({ ok: true, rebased: true, base_rev: "rev-2", conflicts: [] });
    const updated = store.get(draft.draft_id, OWNER.client);
    expect(updated.flows.some((node) => node.id === "tab_2")).toBe(false);
    expect(updated.flows.some((node) => node.id === "n_extra")).toBe(true);
    expect(updated.flows.find((node) => node.id === "tab_1")?.label).toBe("Upstream rename");
    expect(updated.scope_flow_ids).toEqual(["tab_1", "tab_2"]);
  });

  it("redacts credentials from persisted ops while replaying the credential-bearing update_node", async () => {
    const draft = await begin();
    await patch(draft, [
      {
        op: "update_node",
        id: "n_fn",
        fields: {
          name: "Draft Calc",
          func: "msg.payload = 1;\nreturn msg;",
          credentials: { token: "OP-SECRET" },
        },
      },
    ]);
    // In-memory flows keep #17 credential semantics.
    expect(draft.flows.find((node) => node.id === "n_fn")?.credentials).toEqual({ token: "OP-SECRET" });
    const persisted = readFileSync(join(tmp, "drafts", `${draft.draft_id}.json`), "utf8");
    expect(persisted).not.toContain("OP-SECRET");
    const persistedDraft = JSON.parse(persisted) as {
      ops: Array<{ ops?: Array<{ fields?: Record<string, unknown> }> }>;
    };
    expect(persistedDraft.ops[0]?.ops?.[0]?.fields?.credentials).toBeUndefined();
    expect(persistedDraft.ops[0]?.ops?.[0]?.fields?.name).toBe("Draft Calc");
    expect(draft.ops[0]?.ops?.[0]).toMatchObject({ op: "update_node", fields: { name: "Draft Calc" } });
    expect(
      (draft.ops[0]?.ops?.[0] as { fields?: Record<string, unknown> }).fields?.credentials,
    ).toBeUndefined();

    live = {
      rev: "rev-2",
      flows: [...baseFlows(), { id: "n_extra", type: "debug", z: "tab_1", wires: [] }],
    };
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result).toMatchObject({ ok: true, rebased: true, base_rev: "rev-2", conflicts: [] });
    const replayed = store.get(draft.draft_id, OWNER.client).flows.find((node) => node.id === "n_fn");
    expect(replayed?.name).toBe("Draft Calc");
    expect(replayed?.func).toBe("msg.payload = 1;\nreturn msg;");
    expect(replayed && Object.hasOwn(replayed, "credentials")).toBe(false);
  });

  it("reports legacy op records without payloads as unsupported conflicts, never crashing", async () => {
    const draft = await begin();
    const legacy: DraftOpRecord = {
      seq: 1,
      tool: "draft_patch",
      at: new Date(now).toISOString(),
      touched: ["n_fn"],
      summary: "old record",
    };
    draft.ops.push(legacy);
    draft.seq = 1;
    store.save(draft);

    live = { rev: "rev-2", flows: [...baseFlows(), { id: "n_extra", type: "debug", wires: [] }] };
    const result = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(result.ok).toBe(false);
    expect(result.conflicts[0]).toMatchObject({ op_index: 0, op: "draft_patch", target_id: "n_fn" });
    expect(result.conflicts[0]?.message).toContain("no replayable patch payload");
    expect(store.get(draft.draft_id, OWNER.client).base_rev).toBe("rev-1");

    live = { rev: "rev-1", flows: baseFlows() };
    const noop = await draftRebase(
      { store, client: flowSource() },
      { draft_id: draft.draft_id, ownerClient: OWNER.client },
    );
    expect(noop).toMatchObject({ ok: true, rebased: false, conflicts: [] });
  });
});
