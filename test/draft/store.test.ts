import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DRAFT_TTL_MS,
  DraftStore,
  draftDirFromEnv,
  ttlMsFromEnv,
  type DraftStoreOptions,
} from "../../src/draft/store.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode } from "../../src/nodered/types.js";

const CLIENT_A = "client-a";
const CLIENT_B = "client-b";
const TTL = 60 * 60_000;

function node(id: string, value = "x"): NodeRedNode {
  return { id, type: "debug", payload: value };
}

function expectError(fn: () => unknown, code: string): McpError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(code);
    return err as McpError;
  }
  throw new Error("expected function to throw McpError");
}

let tmp: string;
let now: number;
const clock = () => now;
let stores: DraftStore[];

function makeStore(options: Omit<DraftStoreOptions, "now" | "sweepIntervalMs"> = {}): DraftStore {
  const store = new DraftStore({
    now: clock,
    sweepIntervalMs: 0,
    ...options,
    dir: options.dir ?? join(tmp, "drafts"),
  });
  stores.push(store);
  return store;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "draft-store-test-"));
  now = 1_700_000_000_000;
  stores = [];
});

afterEach(() => {
  for (const store of stores) store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("begin", () => {
  it("creates a draft with defaults, isolation, and 0600/0700 on-disk files", () => {
    const dir = join(tmp, "nested", "drafts");
    const store = makeStore({ dir, ttlMs: TTL });
    const inputFlows = [node("n1"), node("n2")];

    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: inputFlows,
    });

    expect(typeof draft.draft_id).toBe("string");
    expect(draft.draft_id.length).toBeGreaterThan(0);
    expect(draft.owner).toEqual({ client: CLIENT_A, tier: "stage" });
    expect(draft.base_rev).toBe("rev-1");
    expect(draft.created_at).toBe(new Date(now).toISOString());
    expect(draft.expires_at).toBe(new Date(now + TTL).toISOString());
    expect(draft.seq).toBe(0);
    expect(draft.ops).toEqual([]);
    expect(draft.refs).toEqual({});
    expect(draft.description).toBeUndefined();
    expect(draft.flow_ids).toBeUndefined();

    inputFlows.push(node("n3"));
    (inputFlows[0] as NodeRedNode).payload = "mutated";
    expect(draft.flows).toEqual([node("n1"), node("n2")]);

    (draft.flows[0] as NodeRedNode).payload = "changed-in-draft";
    expect(inputFlows[0]?.payload).toBe("mutated");
    expect(inputFlows).toHaveLength(3);

    const file = join(dir, `${draft.draft_id}.json`);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("records optional description and flow_ids and honors custom ttlMs", () => {
    const store = makeStore({ ttlMs: TTL });
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      description: "my draft",
      flow_ids: ["tab_1"],
      ttlMs: 5_000,
    });

    expect(draft.description).toBe("my draft");
    expect(draft.flow_ids).toEqual(["tab_1"]);
    expect(draft.expires_at).toBe(new Date(now + 5_000).toISOString());
  });
});

describe("get", () => {
  it("returns the same draft for the owning client", () => {
    const store = makeStore();
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
    });

    expect(store.get(draft.draft_id, CLIENT_A)).toBe(draft);
  });

  it("rejects a different client with ERR_TIER_FORBIDDEN", () => {
    const store = makeStore();
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
    });

    const err = expectError(() => store.get(draft.draft_id, CLIENT_B), "ERR_TIER_FORBIDDEN");
    expect(err.details).toMatchObject({ draft_id: draft.draft_id });
    expect(store.list()).toHaveLength(1);
  });

  it("throws ERR_DRAFT_EXPIRED for missing and malformed ids with recovery guidance", () => {
    const store = makeStore();

    for (const id of ["missing-id", "../evil", "bad/id"]) {
      const err = expectError(() => store.get(id, CLIENT_A), "ERR_DRAFT_EXPIRED");
      expect(err.recovery).toMatch(/draft_begin/);
    }
  });

  it("expires a draft once the clock crosses expires_at and removes it from memory and disk", () => {
    const dir = join(tmp, "drafts");
    const store = makeStore({ dir });
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      ttlMs: 1_000,
    });
    const file = join(dir, `${draft.draft_id}.json`);
    expect(existsSync(file)).toBe(true);

    now += 1_000;
    const err = expectError(() => store.get(draft.draft_id, CLIENT_A), "ERR_DRAFT_EXPIRED");
    expect(err.recovery).toMatch(/draft_begin/);
    expect(existsSync(file)).toBe(false);
    expect(store.list()).toEqual([]);
  });
});

describe("list and isolation", () => {
  it("filters metadata per owner and returns all drafts without flows", () => {
    const store = makeStore();
    const draftA = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1"), node("n2")],
    });
    draftA.seq = 3;
    draftA.ops.push({ seq: 3, tool: "patch", at: new Date(now).toISOString(), touched: ["n1"] });
    const draftB = store.begin({
      owner: { client: CLIENT_B, tier: "stage" },
      base_rev: "rev-2",
      flows: [node("n3")],
    });

    const listA = store.list(CLIENT_A);
    expect(listA).toHaveLength(1);
    expect(listA[0]).toMatchObject({
      draft_id: draftA.draft_id,
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      seq: 3,
      flow_count: 2,
      op_count: 1,
    });
    expect("flows" in (listA[0] as object)).toBe(false);

    const listB = store.list(CLIENT_B);
    expect(listB).toHaveLength(1);
    expect(listB[0]).toMatchObject({
      draft_id: draftB.draft_id,
      owner: { client: CLIENT_B, tier: "stage" },
      seq: 0,
      flow_count: 1,
      op_count: 0,
    });
    expect("flows" in (listB[0] as object)).toBe(false);

    const all = store.list();
    expect(all.map((meta) => meta.draft_id).sort()).toEqual([draftA.draft_id, draftB.draft_id].sort());
  });
});

describe("discard", () => {
  it("returns true then false for the owning client and removes the file", () => {
    const dir = join(tmp, "drafts");
    const store = makeStore({ dir });
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
    });
    const file = join(dir, `${draft.draft_id}.json`);

    expect(store.discard(draft.draft_id, CLIENT_A)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(store.discard(draft.draft_id, CLIENT_A)).toBe(false);
  });

  it("returns false for missing and malformed ids", () => {
    const store = makeStore();
    expect(store.discard("missing-id", CLIENT_A)).toBe(false);
    expect(store.discard("../evil", CLIENT_A)).toBe(false);
    expect(store.discard("bad/id", CLIENT_A)).toBe(false);
  });

  it("returns false for an expired draft and removes its file", () => {
    const dir = join(tmp, "drafts");
    const store = makeStore({ dir });
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      ttlMs: 1_000,
    });
    const file = join(dir, `${draft.draft_id}.json`);

    now += 1_000;
    expect(store.discard(draft.draft_id, CLIENT_A)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("throws ERR_TIER_FORBIDDEN for a wrong client and keeps the draft", () => {
    const store = makeStore();
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
    });

    expectError(() => store.discard(draft.draft_id, CLIENT_B), "ERR_TIER_FORBIDDEN");
    expect(store.get(draft.draft_id, CLIENT_A)).toBe(draft);
  });
});

describe("sweep", () => {
  it("removes only expired drafts and returns the count", () => {
    const store = makeStore();
    const short = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      ttlMs: 1_000,
    });
    const long = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n2")],
      ttlMs: 10_000,
    });

    now += 1_500;
    expect(store.sweep()).toBe(1);
    expect(store.list().map((meta) => meta.draft_id)).toEqual([long.draft_id]);
    expectError(() => store.get(short.draft_id, CLIENT_A), "ERR_DRAFT_EXPIRED");
    expect(store.get(long.draft_id, CLIENT_A).seq).toBe(0);
  });

  it("sweeps expired drafts before listing", () => {
    const store = makeStore();
    store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      ttlMs: 1_000,
    });

    now += 2_000;
    expect(store.list()).toEqual([]);
  });

  it("periodically sweeps with a timer and stops on close", async () => {
    const store = new DraftStore({
      dir: join(tmp, "drafts"),
      now: clock,
      sweepIntervalMs: 10,
    });
    stores.push(store);
    const draft = store.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      ttlMs: 1_000,
    });

    now += 2_000;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(store.list()).toEqual([]);
    expectError(() => store.get(draft.draft_id, CLIENT_A), "ERR_DRAFT_EXPIRED");

    store.close();
    expect(store.list()).toEqual([]);
    expectError(() => store.get(draft.draft_id, CLIENT_A), "ERR_DRAFT_EXPIRED");
  });
});

describe("persistence", () => {
  it("recovers non-expired drafts with mutated state after restart", () => {
    const dir = join(tmp, "drafts");
    const store1 = makeStore({ dir });
    const first = store1.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      description: "first",
      flow_ids: ["tab_1"],
    });
    const second = store1.begin({
      owner: { client: CLIENT_B, tier: "deploy" },
      base_rev: "rev-2",
      flows: [node("n2"), node("n3")],
    });

    first.seq = 1;
    first.ops.push({ seq: 1, tool: "patch_flows", at: new Date(now).toISOString(), touched: ["n1"] });
    first.refs["$a"] = "n1";
    (first.flows[0] as NodeRedNode).payload = "saved";
    store1.save(first);
    store1.close();

    now += 1_000;
    const store2 = makeStore({ dir });

    const recoveredFirst = store2.get(first.draft_id, CLIENT_A);
    expect(recoveredFirst).toMatchObject({
      draft_id: first.draft_id,
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      seq: 1,
      ops: [{ seq: 1, tool: "patch_flows", touched: ["n1"] }],
      refs: { $a: "n1" },
      description: "first",
      flow_ids: ["tab_1"],
    });
    expect(recoveredFirst.flows).toEqual([{ id: "n1", type: "debug", payload: "saved" }]);

    const recoveredSecond = store2.get(second.draft_id, CLIENT_B);
    expect(recoveredSecond.owner).toEqual({ client: CLIENT_B, tier: "deploy" });
    expect(recoveredSecond.flows).toEqual([node("n2"), node("n3")]);
    expect(store2.list()).toHaveLength(2);
  });

  it("drops and deletes expired-at-restart drafts", () => {
    const dir = join(tmp, "drafts");
    const store1 = makeStore({ dir });
    const draft = store1.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
      ttlMs: 1_000,
    });
    const file = join(dir, `${draft.draft_id}.json`);
    store1.close();
    expect(existsSync(file)).toBe(true);

    now += 1_000;
    const store2 = makeStore({ dir });

    expect(store2.list()).toEqual([]);
    expectError(() => store2.get(draft.draft_id, CLIENT_A), "ERR_DRAFT_EXPIRED");
    expect(existsSync(file)).toBe(false);
  });

  it("ignores and removes corrupt and wrong-shape files while loading a valid sibling", () => {
    const dir = join(tmp, "drafts");
    const store1 = makeStore({ dir });
    const valid = store1.begin({
      owner: { client: CLIENT_A, tier: "stage" },
      base_rev: "rev-1",
      flows: [node("n1")],
    });
    store1.close();

    const corruptFile = join(dir, "corrupt.json");
    const wrongShapeFile = join(dir, "wrong-shape.json");
    writeFileSync(corruptFile, "{not json");
    writeFileSync(wrongShapeFile, JSON.stringify({ draft_id: "wrong-shape", flows: "nope" }));

    const store2 = makeStore({ dir });

    expect(existsSync(corruptFile)).toBe(false);
    expect(existsSync(wrongShapeFile)).toBe(false);
    expect(store2.get(valid.draft_id, CLIENT_A).flows).toEqual([node("n1")]);
    expect(store2.list().map((meta) => meta.draft_id)).toEqual([valid.draft_id]);
  });
});

describe("env helpers", () => {
  it("resolves the default draft directory outside cwd and respects NODERED_DRAFT_DIR", () => {
    const fallback = join(tmpdir(), "node-red-flow-mcp", "drafts");
    expect(draftDirFromEnv({})).toBe(fallback);
    expect(draftDirFromEnv({}).startsWith(process.cwd())).toBe(false);

    expect(draftDirFromEnv({ NODERED_DRAFT_DIR: "/var/custom/drafts" })).toBe("/var/custom/drafts");
    expect(draftDirFromEnv({ NODERED_DRAFT_DIR: "  " })).toBe(fallback);
  });

  it("resolves TTL minutes with defaults and fallback for invalid values", () => {
    expect(ttlMsFromEnv({})).toBe(DEFAULT_DRAFT_TTL_MS);
    expect(DEFAULT_DRAFT_TTL_MS).toBe(60 * 60_000);
    expect(ttlMsFromEnv({ NODERED_DRAFT_TTL_MIN: "5" })).toBe(300_000);

    for (const bad of ["banana", "-5", "0", "", "NaN"]) {
      expect(ttlMsFromEnv({ NODERED_DRAFT_TTL_MIN: bad })).toBe(DEFAULT_DRAFT_TTL_MS);
    }
  });
});
