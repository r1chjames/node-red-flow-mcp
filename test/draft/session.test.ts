import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpError } from "../../src/errors.js";
import { draftBegin, draftDiscard, type DraftSession } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import { draftFlowInScope, type DraftOwner } from "../../src/draft/types.js";
import { NodeRedClient } from "../../src/nodered/client.js";
import type { NodeRedNode } from "../../src/nodered/types.js";
import { startMockNodeRed, type MockNodeRed } from "../mock-nodered.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/flows/sample-flows.json", import.meta.url), "utf8"),
) as { rev: string; flows: NodeRedNode[] };

const SECRET_VALUES = [
  "mqtt-user-secret",
  "mqtt-pass-secret",
  "TLS-CERT-SECRET",
  "TLS-KEY-SECRET",
  "CA-SECRET-VALUE",
  "MEMBER-CRED-SECRET",
];

function withoutCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutCredentials(item));
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "credentials") continue;
      copy[key] = withoutCredentials(entry);
    }
    return copy;
  }
  return value;
}

const expectedFlows = withoutCredentials(fixture.flows) as NodeRedNode[];

const ownerA: DraftOwner = { client: "client-a", tier: "stage" };
const ownerB: DraftOwner = { client: "client-b", tier: "deploy" };
const START = 1_700_000_000_000;
const TTL_MS = 60 * 60_000;

let mock: MockNodeRed;
let client: NodeRedClient;
let store: DraftStore;
let tmp: string;
let now: number;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "draft-session-test-"));
  now = START;
  store = new DraftStore({ dir: join(tmp, "drafts"), now: () => now, sweepIntervalMs: 0 });
  mock = await startMockNodeRed((req) => {
    if (req.method === "GET" && req.path === "/flows") return { body: fixture };
    return { status: 404, body: { message: "no mock route" } };
  });
  client = new NodeRedClient({ baseUrl: mock.baseUrl, token: "admin-token" });
});

afterEach(async () => {
  store.close();
  await mock?.close();
  rmSync(tmp, { recursive: true, force: true });
});

function session(): DraftSession {
  return { store, client };
}

function expectMcpError(fn: () => unknown, code: string): McpError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(McpError);
  expect((caught as McpError).code).toBe(code);
  return caught as McpError;
}

describe("draftBegin", () => {
  it("snapshots live rev and flows without writing to Node-RED", async () => {
    const result = await draftBegin(session(), { owner: ownerA });

    expect(result.draft_id).toBeTruthy();
    expect(result.base_rev).toBe("rev-fixture-1");
    expect(result.expires_at).toBe(new Date(START + TTL_MS).toISOString());
    expect(Object.hasOwn(result, "description")).toBe(false);

    const draft = store.get(result.draft_id, ownerA.client);
    expect(draft.flows).toEqual(expectedFlows);
    expect(draft.flows).toHaveLength(fixture.flows.length);
    expect(draft.flows.some((node) => node.id === "tab_heating")).toBe(true);
    expect(draft.flows.some((node) => node.id === "cfg_mqtt")).toBe(true);

    // Credential values are stripped from the snapshot and the persisted file.
    for (const node of draft.flows) expect(Object.hasOwn(node, "credentials")).toBe(false);
    const serialized = JSON.stringify(draft.flows);
    for (const secret of SECRET_VALUES) expect(serialized).not.toContain(secret);
    const persisted = readFileSync(join(tmp, "drafts", `${result.draft_id}.json`), "utf8");
    for (const secret of SECRET_VALUES) expect(persisted).not.toContain(secret);
    expect(JSON.parse(persisted).flows).toEqual(expectedFlows);
    // The live fixture is not mutated by stripping.
    expect(fixture.flows.find((node) => node.id === "cfg_mqtt")?.credentials).toBeDefined();
    expect(draft.owner).toEqual({ client: "client-a", tier: "stage" });
    expect(draft.seq).toBe(0);
    expect(draft.ops).toEqual([]);
    expect(draft.refs).toEqual({});

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]).toMatchObject({ method: "GET", path: "/flows" });
  });

  it("includes description only when passed", async () => {
    const result = await draftBegin(session(), { owner: ownerA, description: "tune heating" });
    expect(result.description).toBe("tune heating");
    expect(store.get(result.draft_id, ownerA.client).description).toBe("tune heating");
  });

  it("dedupes and sorts flow_ids while keeping the full flow snapshot", async () => {
    const result = await draftBegin(session(), {
      owner: ownerA,
      flow_ids: ["tab_heating", "sf_util", "tab_heating"],
    });

    expect(result.flow_ids).toEqual(["sf_util", "tab_heating"]);
    const draft = store.get(result.draft_id, ownerA.client);
    expect(draft.flow_ids).toEqual(["sf_util", "tab_heating"]);
    expect(draft.flows).toEqual(expectedFlows);
    expect(draft.flows.some((node) => node.id === "tab_hot_water")).toBe(true);
    expect(draftFlowInScope(draft, "tab_heating")).toBe(true);
    expect(draftFlowInScope(draft, "tab_hot_water")).toBe(false);
  });

  it("treats an unscoped draft as allowing any flow id", async () => {
    const result = await draftBegin(session(), { owner: ownerA });
    const draft = store.get(result.draft_id, ownerA.client);
    expect(draft.flow_ids).toBeUndefined();
    expect(draftFlowInScope(draft, "tab_hot_water")).toBe(true);
    expect(draftFlowInScope(draft, "anything")).toBe(true);
  });

  it("rejects unknown flow ids, non-tab nodes and empty flow_ids", async () => {
    await expect(draftBegin(session(), { owner: ownerA, flow_ids: ["tab_missing"] })).rejects.toMatchObject({
      code: "ERR_CONFIG_REF_MISSING",
    });
    await expect(draftBegin(session(), { owner: ownerA, flow_ids: ["n_eval"] })).rejects.toMatchObject({
      code: "ERR_CONFIG_REF_MISSING",
    });
    await expect(draftBegin(session(), { owner: ownerA, flow_ids: [] })).rejects.toMatchObject({
      code: "ERR_SCHEMA_VALIDATION",
    });
  });
});

describe("draft isolation", () => {
  it("keeps drafts from two owners as independent snapshots", async () => {
    const resultA = await draftBegin(session(), { owner: ownerA });
    const resultB = await draftBegin(session(), { owner: ownerB });
    const draftA = store.get(resultA.draft_id, ownerA.client);
    const draftB = store.get(resultB.draft_id, ownerB.client);

    draftA.flows.push({ id: "n_fake", type: "debug", z: "tab_heating", name: "Fake", wires: [] });
    const heated = draftA.flows.find((node) => node.id === "tab_heating");
    if (heated) heated.name = "changed";

    expect(draftB.flows).toEqual(expectedFlows);
    expect(fixture.flows.some((node) => node.id === "n_fake")).toBe(false);
    expect(fixture.flows.find((node) => node.id === "tab_heating")?.name).toBeUndefined();

    expectMcpError(() => store.get(draftA.draft_id, ownerB.client), "ERR_TIER_FORBIDDEN");
    expectMcpError(() => store.get(draftB.draft_id, ownerA.client), "ERR_TIER_FORBIDDEN");
  });
});

describe("draftDiscard", () => {
  it("discards idempotently for the owning client", async () => {
    const { draft_id } = await draftBegin(session(), { owner: ownerA });

    expect(draftDiscard(store, draft_id, ownerA.client)).toEqual({
      draft_id,
      discarded: true,
      existed: true,
    });
    expect(draftDiscard(store, draft_id, ownerA.client)).toEqual({
      draft_id,
      discarded: true,
      existed: false,
    });
    expect(draftDiscard(store, "no-such-draft", ownerA.client)).toEqual({
      draft_id: "no-such-draft",
      discarded: true,
      existed: false,
    });
  });

  it("refuses to discard another client's live draft", async () => {
    const { draft_id } = await draftBegin(session(), { owner: ownerA });
    expectMcpError(() => draftDiscard(store, draft_id, ownerB.client), "ERR_TIER_FORBIDDEN");
    expect(store.get(draft_id, ownerA.client).draft_id).toBe(draft_id);
  });

  it("treats an expired draft as already gone", async () => {
    const { draft_id, expires_at } = await draftBegin(session(), { owner: ownerA });
    now = Date.parse(expires_at) + 1;

    expect(draftDiscard(store, draft_id, ownerA.client)).toEqual({
      draft_id,
      discarded: true,
      existed: false,
    });
    expect(store.list(ownerA.client)).toEqual([]);
  });
});

describe("expired draft access", () => {
  it("throws ERR_DRAFT_EXPIRED with draft_begin recovery guidance", async () => {
    const { draft_id, expires_at } = await draftBegin(session(), { owner: ownerA });
    now = Date.parse(expires_at) + 1;

    const err = expectMcpError(() => store.get(draft_id, ownerA.client), "ERR_DRAFT_EXPIRED");
    expect(err.recovery).toContain("draft_begin");
  });
});
