import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import { McpError } from "../../src/errors.js";
import {
  draftPatch,
  type PatchNodeSchema,
  type PatchOp,
  type PatchSchemaSource,
} from "../../src/draft/patch.js";
import { refToId } from "../../src/draft/refs.js";
import type { FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import type { Draft } from "../../src/draft/types.js";
import type { NodeRedNode, NodeSetInfo } from "../../src/nodered/types.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { ToolRegistry, type Tier } from "../../src/tiers.js";
import { registerDraftTools, type DraftToolsOptions } from "../../src/tools/draft.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/flows/sample-flows.json", import.meta.url), "utf8"),
) as { rev: string; flows: NodeRedNode[] };

const fakeFlowSource: FlowSource = { getFlows: async () => structuredClone(fixture) };

const START = 1_700_000_000_000;
const CLIENT = "author";
const HEX16 = /^[0-9a-f]{16}$/;

const schemasByName: Record<string, PatchNodeSchema> = {
  "mqtt in": {
    defaults: {
      name: { value: "", type: "string", required: false },
      topic: { value: "", type: "string", required: false },
      broker: { value: "", type: "config", config_type: "mqtt-broker", required: true },
      qos: { value: "0", type: "string", required: false },
    },
    credentials: ["user", "password"],
    inputs: 0,
    outputs: { dynamic: false, count: 1 },
  },
  trigger: {
    defaults: {
      name: { value: "", type: "string", required: false },
      op: { value: "true", type: "string", required: false },
      pause: { value: "5", type: "string", required: false },
      outputs: { value: 1, type: "number", required: false },
    },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 1 },
  },
  function: {
    defaults: {
      name: { value: "", type: "string", required: false },
      func: { value: null, type: "expression", required: true },
      outputs: { value: 1, type: "number", required: false },
    },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: true, min: 1 },
  },
  "mqtt out": {
    defaults: {
      name: { value: "", type: "string", required: false },
      topic: { value: "", type: "string", required: false },
      broker: { value: "", type: "config", config_type: "mqtt-broker", required: true },
    },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 0 },
  },
  // Node-RED declares `links` as "link in[]": a list of link in nodes.
  "link out": {
    defaults: { links: { value: [], type: "config", config_type: "link in[]", required: false } },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 0 },
  },
  debug: {
    defaults: {
      name: { value: "", type: "string", required: false },
      active: { value: true, type: "boolean", required: false },
    },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 0 },
  },
};

const schemas: PatchSchemaSource = {
  get: async (type) => schemasByName[type],
};

let tmp: string;
let store: DraftStore;
let extraStores: DraftStore[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "patch-test-"));
  store = new DraftStore({ dir: join(tmp, "drafts"), now: () => START, sweepIntervalMs: 0 });
  extraStores = [];
});

afterEach(() => {
  store.close();
  for (const extra of extraStores) extra.close();
  rmSync(tmp, { recursive: true, force: true });
});

function beginDraft(
  options: {
    draft_id?: string;
    flows?: NodeRedNode[];
    flow_ids?: string[];
    targetStore?: DraftStore;
    dir?: string;
  } = {},
): Draft {
  const target =
    options.targetStore ??
    (options.dir ? new DraftStore({ dir: options.dir, now: () => START, sweepIntervalMs: 0 }) : store);
  if (options.dir) extraStores.push(target);
  return target.begin({
    owner: { client: CLIENT, tier: "stage" },
    base_rev: "rev-fixture-1",
    flows: options.flows ?? structuredClone(fixture.flows),
    ...(options.flow_ids !== undefined ? { flow_ids: options.flow_ids } : {}),
    ...(options.draft_id !== undefined ? { draft_id: options.draft_id } : {}),
  });
}

async function patch(
  draftId: string,
  ops: PatchOp[],
  options: { callerTier?: Tier; schemas?: PatchSchemaSource; targetStore?: DraftStore } = {},
) {
  return draftPatch(
    { store: options.targetStore ?? store },
    {
      draft_id: draftId,
      ownerClient: CLIENT,
      callerTier: options.callerTier ?? "stage",
      ops,
      schemas: options.schemas ?? schemas,
      now: () => START,
    },
  );
}

async function expectPatchError(action: Promise<unknown>, code: string, opIndex?: number): Promise<McpError> {
  let caught: unknown;
  try {
    await action;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(McpError);
  const error = caught as McpError;
  expect(error.code).toBe(code);
  if (opIndex !== undefined) {
    expect(error.details?.op_index).toBe(opIndex);
    expect(error.message).toContain(`op[${opIndex}]`);
  }
  return error;
}

function nodeById(draft: Draft, id: string): NodeRedNode | undefined {
  return draft.flows.find((node) => node.id === id);
}

const solarOps = (): PatchOp[] => [
  {
    op: "add_node",
    ref: "$solar_in",
    z: "tab_hot_water",
    type: "mqtt in",
    name: "Solar export",
    topic: "solar/export",
    broker: "cfg_mqtt",
  },
  {
    op: "add_node",
    ref: "$debounce",
    z: "tab_hot_water",
    type: "trigger",
    name: "Debounce 5 min",
    pause: "5",
  },
  {
    op: "add_node",
    ref: "$hw_temp",
    z: "tab_hot_water",
    type: "mqtt in",
    name: "Hot water temp",
    topic: "hot_water/temp",
    broker: "cfg_mqtt",
  },
  {
    op: "add_node",
    ref: "$eval",
    z: "tab_hot_water",
    type: "function",
    name: "Immersion calc",
    func: "return msg;",
  },
  {
    op: "add_node",
    ref: "$relay_out",
    z: "tab_hot_water",
    type: "mqtt out",
    name: "Immersion relay",
    topic: "heating/immersion/set",
    broker: "cfg_mqtt",
  },
  { op: "wire", from: "$solar_in", port: 0, to: "$debounce" },
  { op: "wire", from: "$debounce", port: 0, to: "$eval" },
  { op: "wire", from: "$hw_temp", port: 0, to: "$eval" },
  { op: "wire", from: "$eval", port: 0, to: "$relay_out" },
  {
    op: "create_group",
    z: "tab_hot_water",
    name: "Solar surplus immersion",
    nodes: ["$solar_in", "$debounce", "$hw_temp", "$eval", "$relay_out"],
  },
];

describe("$ref deterministic ids", () => {
  it("produces the same 16-hex ids for two identical patches on the same draft_id", async () => {
    const ops = (): PatchOp[] => [
      { op: "add_tab", ref: "$solar_tab", label: "Solar" },
      {
        op: "add_node",
        ref: "$solar_in",
        z: "$solar_tab",
        type: "mqtt in",
        name: "Solar in",
        topic: "solar/export",
        broker: "cfg_mqtt",
      },
    ];
    const storeA = new DraftStore({ dir: join(tmp, "drafts-a"), now: () => START, sweepIntervalMs: 0 });
    const storeB = new DraftStore({ dir: join(tmp, "drafts-b"), now: () => START, sweepIntervalMs: 0 });
    extraStores.push(storeA, storeB);
    const draftA = beginDraft({ draft_id: "det-draft", targetStore: storeA });
    const draftB = beginDraft({ draft_id: "det-draft", targetStore: storeB });
    const [resultA, resultB] = await Promise.all([
      patch(draftA.draft_id, ops(), { targetStore: storeA }),
      patch(draftB.draft_id, ops(), { targetStore: storeB }),
    ]);

    const tabId = refToId("det-draft", "$solar_tab");
    const nodeId = refToId("det-draft", "$solar_in");
    expect(tabId).toMatch(HEX16);
    expect(nodeId).toMatch(HEX16);
    expect(resultA.refs).toEqual({ $solar_tab: tabId, $solar_in: nodeId });
    expect(resultB.refs).toEqual(resultA.refs);
    expect(nodeById(draftA, nodeId)?.z).toBe(tabId);
    expect(draftB.flows.map((node) => node.id)).toEqual(draftA.flows.map((node) => node.id));
  });

  it("separates ids across draft ids and alias names", () => {
    const base = refToId("draft-1", "$solar_in");
    expect(base).toMatch(HEX16);
    expect(refToId("draft-2", "$solar_in")).not.toBe(base);
    expect(refToId("draft-1", "$other")).not.toBe(base);
    expect(refToId("draft-1", "$solar_in")).toBe(base);
  });

  it("rejects duplicate alias definitions and malformed refs, naming the op index", async () => {
    const draft = beginDraft();
    const duplicateOps: PatchOp[] = [
      { op: "add_tab", ref: "$dup", label: "One" },
      { op: "add_tab", ref: "$dup", label: "Two" },
    ];
    await expectPatchError(patch(draft.draft_id, duplicateOps), "ERR_SCHEMA_VALIDATION", 1);
    expect(draft.flows.length).toBe(fixture.flows.length);

    for (const badRef of ["solar_in", "$", "$bad alias"]) {
      const badOps: PatchOp[] = [{ op: "add_tab", ref: badRef, label: "Bad" }];
      await expectPatchError(patch(draft.draft_id, badOps), "ERR_SCHEMA_VALIDATION", 0);
      expect(draft.flows.length).toBe(fixture.flows.length);
    }
  });
});

describe("tab and subflow ops", () => {
  it("add_tab lands disabled with d: true and extends a scoped draft", async () => {
    const draft = beginDraft({ flow_ids: ["tab_heating"] });
    const result = await patch(draft.draft_id, [
      { op: "add_tab", ref: "$new_tab", label: "New tab", info: "created" },
    ]);
    const id = refToId(draft.draft_id, "$new_tab");
    expect(result.refs).toEqual({ $new_tab: id });
    const tab = nodeById(draft, id);
    expect(tab).toMatchObject({
      id,
      type: "tab",
      label: "New tab",
      info: "created",
      d: true,
      disabled: true,
    });
    expect(draft.flow_ids).toContain(id);
  });

  it("update_tab merges fields, syncs d/disabled, and refuses type change", async () => {
    const draft = beginDraft();
    await patch(draft.draft_id, [
      { op: "update_tab", id: "tab_heating", fields: { label: "Heating v2", disabled: true } },
    ]);
    expect(nodeById(draft, "tab_heating")).toMatchObject({
      label: "Heating v2",
      info: "Heat pump and immersion relay",
      d: true,
      disabled: true,
    });

    await patch(draft.draft_id, [{ op: "update_tab", id: "tab_heating", fields: { d: false } }]);
    expect(nodeById(draft, "tab_heating")).toMatchObject({ d: false, disabled: false });

    await expectPatchError(
      patch(draft.draft_id, [{ op: "update_tab", id: "tab_heating", fields: { type: "subflow" } }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "update_tab", id: "tab_heating", fields: { id: "other" } }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
  });

  it("remove_tab requires admin tier, force for non-empty flows, and removes contained nodes", async () => {
    const draft = beginDraft();
    for (const tier of ["stage", "deploy"] as const) {
      await expectPatchError(
        patch(draft.draft_id, [{ op: "remove_tab", id: "tab_old", force: true }], { callerTier: tier }),
        "ERR_TIER_FORBIDDEN",
        0,
      );
      expect(nodeById(draft, "tab_old")).toBeDefined();
    }

    await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_tab", id: "tab_old" }], { callerTier: "admin" }),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    expect(nodeById(draft, "tab_old")).toBeDefined();

    await patch(draft.draft_id, [{ op: "remove_tab", id: "tab_old", force: true }], { callerTier: "admin" });
    expect(nodeById(draft, "tab_old")).toBeUndefined();
    expect(nodeById(draft, "n_old")).toBeUndefined();
  });

  it("adds and updates subflow definitions and force-removes a referenced subflow", async () => {
    const draft = beginDraft();
    await patch(draft.draft_id, [
      {
        op: "add_subflow",
        ref: "$sf_new",
        name: "New subflow",
        category: "Utility",
        env: [{ name: "LIMIT", value: "5" }],
      },
    ]);
    const id = refToId(draft.draft_id, "$sf_new");
    expect(nodeById(draft, id)).toMatchObject({
      id,
      type: "subflow",
      name: "New subflow",
      category: "Utility",
      in: [],
      out: [],
      env: [{ name: "LIMIT", value: "5" }],
      d: true,
    });

    await patch(draft.draft_id, [{ op: "update_subflow", id, fields: { name: "Renamed", category: "X" } }]);
    expect(nodeById(draft, id)).toMatchObject({ name: "Renamed", category: "X" });

    await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_tab", id: "sf_util" }], { callerTier: "admin" }),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await patch(draft.draft_id, [{ op: "remove_tab", id: "sf_util", force: true }], { callerTier: "admin" });
    expect(nodeById(draft, "sf_util")).toBeUndefined();
    expect(nodeById(draft, "sf_member")).toBeUndefined();
    expect(nodeById(draft, "n_sf_inst")).toBeUndefined();
  });
});

describe("scoped flow isolation", () => {
  it("refuses removing a subflow definition when instances live on out-of-scope tabs", async () => {
    const draft = beginDraft({ flow_ids: ["tab_heating", "sf_util"] });
    const hotWaterBefore = JSON.stringify(
      draft.flows.filter((node) => node.z === "tab_hot_water" || node.id === "tab_hot_water"),
    );
    const error = await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_tab", id: "sf_util", force: true }], { callerTier: "admin" }),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    expect(error.message).toContain("n_sf_inst");
    expect(error.details?.blocking_ids).toEqual(["n_sf_inst"]);
    expect(error.details?.out_of_scope_z).toEqual(["tab_hot_water"]);
    expect(nodeById(draft, "sf_util")).toBeDefined();
    expect(nodeById(draft, "sf_member")).toBeDefined();
    const hotWaterAfter = JSON.stringify(
      draft.flows.filter((node) => node.z === "tab_hot_water" || node.id === "tab_hot_water"),
    );
    expect(hotWaterAfter).toBe(hotWaterBefore);
  });

  it("ignores presentation/data fields when detecting config references and treats z:'' as config-like", async () => {
    const flows = structuredClone(fixture.flows);
    flows.push({ id: "cfg_empty_z", type: "tls-config", z: "", name: "Empty z" });
    const draft = beginDraft({ flows });

    // topic equal to a config id must not block stage-tier removal of an unreferenced config node.
    await patch(draft.draft_id, [{ op: "update_node", id: "n_in_flow", fields: { topic: "cfg_unused" } }]);
    await patch(draft.draft_id, [{ op: "remove_node", id: "cfg_unused" }]);
    expect(nodeById(draft, "cfg_unused")).toBeUndefined();

    // z:"" node behaves as a config node (matches inspect.flowOf/isConfigNode).
    await patch(draft.draft_id, [{ op: "update_node", id: "n_out_off", fields: { tls: "cfg_empty_z" } }]);
    await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_node", id: "cfg_empty_z", force: true }], {
        callerTier: "stage",
      }),
      "ERR_TIER_FORBIDDEN",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "update_node", id: "cfg_empty_z", fields: { type: "other" } }]),
      "ERR_CREDENTIAL_RISK",
      0,
    );
    await patch(draft.draft_id, [{ op: "remove_node", id: "cfg_empty_z", force: true }], {
      callerTier: "admin",
    });
    expect(nodeById(draft, "cfg_empty_z")).toBeUndefined();
  });
});

describe("node ops", () => {
  it("add_node populates schema defaults, excludes credentials, and initializes wires", async () => {
    const draft = beginDraft();
    const result = await patch(draft.draft_id, [
      {
        op: "add_node",
        ref: "$solar_in",
        z: "tab_heating",
        type: "mqtt in",
        name: "Solar in",
        topic: "solar/export",
        broker: "cfg_mqtt",
      },
    ]);
    const id = refToId(draft.draft_id, "$solar_in");
    expect(result.refs).toEqual({ $solar_in: id });
    expect(result.touched).toContain(id);
    const node = nodeById(draft, id);
    expect(node).toMatchObject({
      id,
      type: "mqtt in",
      z: "tab_heating",
      name: "Solar in",
      topic: "solar/export",
      broker: "cfg_mqtt",
      qos: "0",
      wires: [[]],
    });
    expect(node && "credentials" in node).toBe(false);
    expect(draft.refs.$solar_in).toBe(id);

    await patch(draft.draft_id, [
      {
        op: "add_node",
        ref: "$trig",
        z: "tab_heating",
        type: "trigger",
        fields: { op: "false", pause: "10" },
      },
    ]);
    expect(nodeById(draft, refToId(draft.draft_id, "$trig"))).toMatchObject({
      type: "trigger",
      op: "false",
      pause: "10",
    });
  });

  it("add_node accepts links to link in nodes only", async () => {
    const draft = beginDraft({ flow_ids: ["tab_heating"] });
    await expectPatchError(
      patch(draft.draft_id, [{ op: "add_node", z: "tab_heating", type: "link out", links: ["cfg_ha"] }]),
      "ERR_CONFIG_REF_MISSING",
      0,
    );
    await patch(draft.draft_id, [
      { op: "add_node", z: "tab_heating", type: "link out", links: ["n_link_in"] },
    ]);
  });

  it("add_node rejects unknown types, missing z, out-of-scope z, missing required fields, bad config refs and blank credentials", async () => {
    const draft = beginDraft({ flow_ids: ["tab_heating"] });
    await expectPatchError(
      patch(draft.draft_id, [{ op: "add_node", z: "tab_heating", type: "does-not-exist" }]),
      "ERR_UNKNOWN_NODE_TYPE",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "add_node", z: "tab_missing", type: "debug" }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "add_node", z: "tab_hot_water", type: "debug" }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "add_node", z: "tab_heating", type: "function", name: "No func" }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "add_node", z: "tab_heating", type: "mqtt in", broker: "cfg_ha" }]),
      "ERR_CONFIG_REF_MISSING",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [
        {
          op: "add_node",
          z: "tab_heating",
          type: "mqtt in",
          broker: "cfg_mqtt",
          credentials: { user: "" },
        },
      ]),
      "ERR_CREDENTIAL_RISK",
      0,
    );
    expect(draft.flows.length).toBe(fixture.flows.length);
  });

  it("update_node merges fields, preserves untouched fields and credentials, and guards type/credentials", async () => {
    const flows = structuredClone(fixture.flows);
    const draft = beginDraft({ flows });
    await patch(draft.draft_id, [{ op: "update_node", id: "n_ha", fields: { name: "Tank temp v2" } }]);
    const updated = nodeById(draft, "n_ha");
    expect(updated).toMatchObject({
      name: "Tank temp v2",
      entity_id: "sensor.hot_water_tank",
      z: "tab_hot_water",
      server: "cfg_ha",
    });
    expect(updated?.credentials).toEqual({ token: "MEMBER-CRED-SECRET" });

    for (const credentials of [null, {}, { token: "" }, { token: null }, { token: "   " }]) {
      await expectPatchError(
        patch(draft.draft_id, [{ op: "update_node", id: "n_ha", fields: { credentials } }]),
        "ERR_CREDENTIAL_RISK",
        0,
      );
    }
    expect(nodeById(draft, "n_ha")?.credentials).toEqual({ token: "MEMBER-CRED-SECRET" });

    await patch(draft.draft_id, [
      { op: "update_node", id: "cfg_tls", fields: { credentials: { cert: "NEW-CERT" } } },
    ]);
    expect(nodeById(draft, "cfg_tls")?.credentials).toEqual({
      cert: "NEW-CERT",
      key: "TLS-KEY-SECRET",
      ca: "CA-SECRET-VALUE",
    });

    await expectPatchError(
      patch(draft.draft_id, [{ op: "update_node", id: "n_eval", fields: { type: "debug" } }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "update_node", id: "cfg_mqtt", fields: { type: "http request" } }]),
      "ERR_CREDENTIAL_RISK",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "update_node", id: "missing", fields: { name: "x" } }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
  });

  it("remove_node strips dangling incoming wire refs and group membership", async () => {
    const draft = beginDraft();
    await patch(draft.draft_id, [
      {
        op: "create_group",
        ref: "$group",
        z: "tab_heating",
        name: "Heating group",
        nodes: ["n_in_flow", "n_eval"],
      },
    ]);
    await patch(draft.draft_id, [{ op: "remove_node", id: "n_eval" }]);
    expect(nodeById(draft, "n_eval")).toBeUndefined();
    expect(nodeById(draft, "n_in_flow")?.wires).toEqual([[]]);
    expect(nodeById(draft, refToId(draft.draft_id, "$group"))?.nodes).toEqual(["n_in_flow"]);

    await patch(draft.draft_id, [{ op: "remove_node", id: "n_out_on" }]);
    expect(nodeById(draft, "n_switch")?.wires).toEqual([[], ["n_out_off"]]);

    await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_node", id: "tab_heating" }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
  });

  it("guards referenced config-node removal behind admin tier and force", async () => {
    const draft = beginDraft();
    await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_node", id: "cfg_mqtt", force: true }], { callerTier: "stage" }),
      "ERR_TIER_FORBIDDEN",
      0,
    );
    const noForce = await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_node", id: "cfg_mqtt" }], { callerTier: "admin" }),
      "ERR_CREDENTIAL_RISK",
      0,
    );
    expect(noForce.details?.referenced_by).toEqual(expect.arrayContaining(["n_in_flow", "n_out_on"]));
    expect(nodeById(draft, "cfg_mqtt")).toBeDefined();

    await expectPatchError(
      patch(draft.draft_id, [{ op: "remove_node", id: "cfg_tls", force: true }], { callerTier: "stage" }),
      "ERR_TIER_FORBIDDEN",
      0,
    );
    await patch(draft.draft_id, [{ op: "remove_node", id: "cfg_unused" }]);
    expect(nodeById(draft, "cfg_unused")).toBeUndefined();

    await patch(draft.draft_id, [{ op: "remove_node", id: "cfg_mqtt", force: true }], {
      callerTier: "admin",
    });
    expect(nodeById(draft, "cfg_mqtt")).toBeUndefined();
  });
});

describe("wire and unwire", () => {
  it("wires and unwires by $ref, avoiding duplicate entries, and treats unwire as idempotent", async () => {
    const draft = beginDraft();
    await patch(draft.draft_id, [
      {
        op: "add_node",
        ref: "$a",
        z: "tab_heating",
        type: "mqtt in",
        broker: "cfg_mqtt",
        topic: "a",
      },
      { op: "add_node", ref: "$b", z: "tab_heating", type: "debug" },
      { op: "wire", from: "$a", port: 0, to: "$b" },
      { op: "wire", from: "$a", port: 0, to: "$b" },
    ]);
    const aId = refToId(draft.draft_id, "$a");
    const bId = refToId(draft.draft_id, "$b");
    const a = nodeById(draft, aId);
    expect(a?.wires).toEqual([[bId]]);

    await patch(draft.draft_id, [{ op: "unwire", from: "$a", to: "$b" }]);
    expect(nodeById(draft, aId)?.wires).toEqual([[]]);
    await patch(draft.draft_id, [{ op: "unwire", from: "$a", port: 0, to: "$b" }]);
    expect(nodeById(draft, aId)?.wires).toEqual([[]]);

    await patch(draft.draft_id, [{ op: "wire", from: "$a", to: "$b" }]);
    expect(nodeById(draft, aId)?.wires).toEqual([[bId]]);
  });

  it("rejects cross-tab wires, out-of-bounds/negative ports, and unresolved refs with op index", async () => {
    const draft = beginDraft();
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "n_out_on", port: 0, to: "n_hw_debug" }]),
      "ERR_CROSS_TAB_WIRE",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "n_out_on", port: 0, to: "n_out_off" }]),
      "ERR_WIRE_PORT_OOB",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "n_in_flow", port: -1, to: "n_out_off" }]),
      "ERR_WIRE_PORT_OOB",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "n_switch", port: 2, to: "n_out_off" }]),
      "ERR_WIRE_PORT_OOB",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "$missing", port: 0, to: "n_out_off" }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "n_switch", port: 0, to: "cfg_mqtt" }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );

    await patch(draft.draft_id, [{ op: "wire", from: "n_switch", port: 1, to: "n_out_off" }]);
    expect(nodeById(draft, "n_switch")?.wires).toEqual([["n_out_on"], ["n_out_off"]]);
  });
});

describe("switch effective outputs", () => {
  it("uses switch.rules.length ahead of node.outputs and falls back when rules are absent", async () => {
    const flows = structuredClone(fixture.flows);
    flows.push(
      {
        id: "sw_one_rule",
        type: "switch",
        z: "tab_heating",
        rules: [{ t: "eq", v: "1", vt: "str" }],
        outputs: 3,
        wires: [[]],
      },
      {
        id: "sw_two_rules",
        type: "switch",
        z: "tab_heating",
        rules: [{ t: "eq", v: "1", vt: "str" }, { t: "else" }],
        wires: [[]],
      },
      { id: "sw_no_rules", type: "switch", z: "tab_heating", outputs: 2, wires: [[], []] },
    );
    const draft = beginDraft({ flows });

    await patch(draft.draft_id, [{ op: "wire", from: "sw_one_rule", port: 0, to: "n_out_off" }]);
    expect(nodeById(draft, "sw_one_rule")?.wires).toEqual([["n_out_off"]]);
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "sw_one_rule", port: 1, to: "n_out_on" }]),
      "ERR_WIRE_PORT_OOB",
      0,
    );

    await patch(draft.draft_id, [{ op: "wire", from: "sw_two_rules", port: 1, to: "n_out_off" }]);
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "sw_two_rules", port: 2, to: "n_out_off" }]),
      "ERR_WIRE_PORT_OOB",
      0,
    );

    await patch(draft.draft_id, [{ op: "wire", from: "sw_no_rules", port: 1, to: "n_out_off" }]);
    await expectPatchError(
      patch(draft.draft_id, [{ op: "wire", from: "sw_no_rules", port: 2, to: "n_out_off" }]),
      "ERR_WIRE_PORT_OOB",
      0,
    );
  });
});

describe("groups, comments and disabled", () => {
  it("create_group wraps nodes with fitted coordinates", async () => {
    const draft = beginDraft();
    await patch(draft.draft_id, [
      {
        op: "add_node",
        ref: "$a",
        z: "tab_heating",
        type: "mqtt in",
        broker: "cfg_mqtt",
        topic: "a",
        x: 100,
        y: 100,
      },
      {
        op: "add_node",
        ref: "$b",
        z: "tab_heating",
        type: "debug",
        x: 300,
        y: 200,
      },
      { op: "create_group", ref: "$g", z: "tab_heating", name: "Pair", nodes: ["$a", "$b"] },
    ]);
    const aId = refToId(draft.draft_id, "$a");
    const bId = refToId(draft.draft_id, "$b");
    const group = nodeById(draft, refToId(draft.draft_id, "$g"));
    expect(group).toMatchObject({ type: "group", name: "Pair", z: "tab_heating", nodes: [aId, bId] });
    expect(typeof group?.x).toBe("number");
    expect((group?.x as number) < 100).toBe(true);
    expect((group?.y as number) < 100).toBe(true);
    expect((group?.w as number) > 200).toBe(true);
    expect((group?.h as number) > 100).toBe(true);

    await expectPatchError(
      patch(draft.draft_id, [{ op: "create_group", z: "tab_heating", name: "Bad", nodes: ["$missing"] }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
    await expectPatchError(
      patch(draft.draft_id, [{ op: "create_group", z: "tab_heating", name: "Bad", nodes: ["n_hw_debug"] }]),
      "ERR_SCHEMA_VALIDATION",
      0,
    );
  });

  it("add_comment creates a comment node and set_disabled toggles node/tab state", async () => {
    const draft = beginDraft();
    await patch(draft.draft_id, [
      { op: "add_comment", ref: "$note", z: "tab_heating", name: "Note", info: "Check this" },
      { op: "add_comment", z: "tab_heating", name: "Auto" },
    ]);
    const commentId = refToId(draft.draft_id, "$note");
    const comment = nodeById(draft, commentId);
    expect(comment).toMatchObject({
      id: commentId,
      type: "comment",
      name: "Note",
      info: "Check this",
      z: "tab_heating",
      wires: [],
    });
    const autoComment = draft.flows.find((node) => node.type === "comment" && node.name === "Auto");
    expect(autoComment?.id).toMatch(HEX16);

    await patch(draft.draft_id, [
      { op: "set_disabled", id: "n_ha", disabled: true },
      { op: "set_disabled", id: "tab_old", disabled: false },
    ]);
    expect(nodeById(draft, "n_ha")?.d).toBe(true);
    expect(nodeById(draft, "tab_old")).toMatchObject({ d: false, disabled: false });
  });
});

describe("atomicity", () => {
  it("rolls the draft back byte-identically and names the 0-based failing op index", async () => {
    const draft = beginDraft();
    const beforeJson = JSON.stringify(draft);
    const file = join(tmp, "drafts", `${draft.draft_id}.json`);
    const beforeFile = readFileSync(file, "utf8");
    const ops: PatchOp[] = [
      { op: "add_tab", ref: "$tmp_tab", label: "Temp" },
      {
        op: "add_node",
        ref: "$tmp_node",
        z: "tab_heating",
        type: "debug",
        name: "Temp node",
      },
      { op: "wire", from: "n_in_flow", port: 0, to: "$tmp_node" },
      { op: "update_node", id: "n_eval", fields: { name: "Changed" } },
      { op: "update_node", id: "missing-node", fields: { name: "Nope" } },
      { op: "add_comment", z: "tab_heating", name: "After failure" },
    ];
    const error = await expectPatchError(patch(draft.draft_id, ops), "ERR_SCHEMA_VALIDATION", 4);
    expect(error.message).toContain("op[4] failed");
    expect(JSON.stringify(draft)).toBe(beforeJson);
    expect(readFileSync(file, "utf8")).toBe(beforeFile);
    expect(draft.seq).toBe(0);
    expect(draft.ops).toEqual([]);
    expect(draft.refs).toEqual({});
  });
});

describe("SPEC.md solar immersion worked example", () => {
  it("applies as one draft_patch call and lands nodes, wires, group and $ref ids", async () => {
    const draft = beginDraft({ flow_ids: ["tab_hot_water"], flows: structuredClone(fixture.flows) });
    const result = await patch(draft.draft_id, solarOps());

    expect(result.applied).toBe(10);
    expect(result.seq).toBe(1);
    expect(draft.seq).toBe(1);
    expect(draft.ops).toHaveLength(1);
    expect(draft.ops[0]).toMatchObject({ seq: 1, tool: "draft_patch" });
    expect(result.draft.seq).toBe(1);

    const ids = Object.fromEntries(
      ["$solar_in", "$debounce", "$hw_temp", "$eval", "$relay_out"].map((alias) => [
        alias,
        refToId(draft.draft_id, alias),
      ]),
    );
    for (const [alias, id] of Object.entries(ids)) {
      expect(id).toMatch(HEX16);
      expect(result.refs[alias]).toBe(id);
      expect(draft.refs[alias]).toBe(id);
    }
    expect(Object.keys(result.refs).sort()).toEqual(Object.keys(ids).sort());

    const solarIn = nodeById(draft, ids.$solar_in);
    const debounce = nodeById(draft, ids.$debounce);
    const hwTemp = nodeById(draft, ids.$hw_temp);
    const evalNode = nodeById(draft, ids.$eval);
    const relayOut = nodeById(draft, ids.$relay_out);

    expect(solarIn).toMatchObject({ type: "mqtt in", z: "tab_hot_water", qos: "0" });
    expect(debounce).toMatchObject({
      type: "trigger",
      z: "tab_hot_water",
      pause: "5",
      op: "true",
    });
    expect(hwTemp).toMatchObject({ type: "mqtt in", z: "tab_hot_water" });
    expect(evalNode).toMatchObject({ type: "function", z: "tab_hot_water", outputs: 1 });
    expect(relayOut).toMatchObject({ type: "mqtt out", z: "tab_hot_water", wires: [] });
    for (const node of [solarIn, debounce, hwTemp, evalNode, relayOut]) {
      expect(node && "credentials" in node).toBe(false);
    }

    expect(solarIn?.wires).toEqual([[ids.$debounce]]);
    expect(debounce?.wires).toEqual([[ids.$eval]]);
    expect(hwTemp?.wires).toEqual([[ids.$eval]]);
    expect(evalNode?.wires).toEqual([[ids.$relay_out]]);

    const group = draft.flows.find(
      (node) => node.type === "group" && node.name === "Solar surplus immersion",
    );
    expect(group).toBeDefined();
    expect(group?.id).toMatch(HEX16);
    expect(group?.z).toBe("tab_hot_water");
    expect(group?.nodes).toEqual([ids.$solar_in, ids.$debounce, ids.$hw_temp, ids.$eval, ids.$relay_out]);
    for (const key of ["x", "y", "w", "h"]) {
      expect(typeof group?.[key]).toBe("number");
    }
    // Original tab and its existing nodes are untouched.
    expect(nodeById(draft, "tab_hot_water")).toBeDefined();
    expect(nodeById(draft, "n_ha")).toBeDefined();
    expect(draft.flow_ids).toEqual(["tab_hot_water"]);
  });
});

describe("draft_patch MCP tool", () => {
  const STAGE: ClientIdentity = { client: "author-a", tier: "stage" };
  const ADMIN: ClientIdentity = { client: "author-a", tier: "admin" };
  const READER: ClientIdentity = { client: "reader", tier: "read" };
  let cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanup) await fn();
    cleanup = [];
  });

  async function connect(
    identity: ClientIdentity,
    options: DraftToolsOptions = { client: fakeFlowSource, store, schemas },
  ): Promise<{ client: Client; registry: ToolRegistry }> {
    const registry = new ToolRegistry();
    const server = createMcpServer({
      identity,
      registry,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registerTools: (registrar: ToolRegistrar, context: ServerContext) =>
        registerDraftTools(registrar, context, options),
    });
    const client = new Client({ name: "patch-tool-test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });
    return { client, registry };
  }

  async function callTool(
    client: Client,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ isError: boolean; json: Record<string, unknown>; text: string }> {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content[0];
    const text = first && first.type === "text" ? first.text : "";
    return { isError: result.isError === true, json: text === "" ? {} : JSON.parse(text), text };
  }

  it("lists draft_patch at stage tier with the op union schema in tools/list", async () => {
    const { client, registry } = await connect(STAGE);
    expect(registry.tierOf("draft_patch")).toBe("stage");

    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "draft_patch");
    expect(tool).toBeDefined();
    const input = tool?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(input.type).toBe("object");
    expect(Object.keys(input.properties).sort()).toEqual(["draft_id", "ops"]);
    expect(input.required?.sort()).toEqual(["draft_id", "ops"]);
    const ops = input.properties.ops as {
      type: string;
      minItems: number;
      items: { oneOf: Array<{ properties: { op: { const: string } } }> };
    };
    expect(ops).toMatchObject({ type: "array", minItems: 1 });
    const opNames = ops.items.oneOf.map((variant) => variant.properties.op.const).sort();
    expect(opNames).toEqual(
      [
        "add_tab",
        "update_tab",
        "remove_tab",
        "add_subflow",
        "update_subflow",
        "add_node",
        "update_node",
        "remove_node",
        "wire",
        "unwire",
        "create_group",
        "add_comment",
        "set_disabled",
      ].sort(),
    );
  });

  it("applies a patch at stage tier through the tool and enforces tier and argument validation", async () => {
    const { client } = await connect(STAGE);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_hot_water"] });
    expect(started.isError).toBe(false);
    const draftId = String(started.json.draft_id);

    const patched = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: solarOps(),
    });
    expect(patched.isError).toBe(false);
    expect(patched.json).toMatchObject({ draft_id: draftId, applied: 10, seq: 1 });
    const refs = patched.json.refs as Record<string, string>;
    expect(refs.$solar_in).toMatch(HEX16);

    const emptyOps = await callTool(client, "draft_patch", { draft_id: draftId, ops: [] });
    expect(emptyOps.isError).toBe(true);
    expect(emptyOps.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const badOp = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "not_an_op" }],
    });
    expect(badOp.isError).toBe(true);
    expect(badOp.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const { client: readerClient } = await connect(READER);
    const forbidden = await callTool(readerClient, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "set_disabled", id: "tab_old", disabled: false }],
    });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.json).toMatchObject({ code: "ERR_TIER_FORBIDDEN", required_tier: "stage" });

    const missing = await callTool(client, "draft_patch", {
      draft_id: "no-such-draft",
      ops: [{ op: "set_disabled", id: "tab_old", disabled: false }],
    });
    expect(missing.isError).toBe(true);
    expect(missing.json.code).toBe("ERR_DRAFT_EXPIRED");
  });

  it("fills a settings-backed version from the runtime and refuses to omit it when unavailable", async () => {
    const add = async (settings: Record<string, unknown>, fields: Record<string, unknown> = {}) => {
      const { client } = await connect(STAGE, {
        store,
        client: {
          getFlows: async () => structuredClone(fixture),
          getNodes: async () => [],
          getNodesHtml: async () =>
            `<script>var d={inputs:1,outputs:1,defaults:{version:{value:RED.settings.get("haVersion",0)}}};RED.nodes.registerType("ha",d)</script>`,
          getSettings: async () => settings,
        },
      });
      const started = await callTool(client, "draft_begin", { flow_ids: ["tab_heating"] });
      const draftId = String(started.json.draft_id);
      const patched = await callTool(client, "draft_patch", {
        draft_id: draftId,
        ops: [{ op: "add_node", ref: "$ha", z: "tab_heating", type: "ha", fields }],
      });
      return { draftId, patched };
    };

    const resolved = await add({ haVersion: 7 });
    expect(resolved.patched.isError).toBe(false);
    expect(nodeById(store.get(resolved.draftId, "author-a"), refToId(resolved.draftId, "$ha"))).toMatchObject(
      {
        version: 7,
      },
    );

    const missing = await add({});
    expect(missing.patched.isError).toBe(true);
    expect(missing.patched.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(JSON.stringify(missing.patched.json)).toContain("version");
    expect((await add({}, { version: null })).patched.isError).toBe(false);
  });

  it("uses the injected client for the palette when schemas are not provided", async () => {
    const html = readFileSync(new URL("../fixtures/palette/nodes.html", import.meta.url), "utf8");
    const nodeSets = JSON.parse(
      readFileSync(new URL("../fixtures/palette/nodes-list.json", import.meta.url), "utf8"),
    ) as NodeSetInfo[];
    let nodesCalls = 0;
    const fakePaletteClient = {
      getFlows: async () => structuredClone(fixture),
      getNodes: async () => {
        nodesCalls += 1;
        return nodeSets;
      },
      getNodesHtml: async () => html,
    };
    const { client } = await connect(STAGE, { store, client: fakePaletteClient });
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_heating"] });
    expect(started.isError).toBe(false);
    const draftId = String(started.json.draft_id);
    const patched = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "add_node", ref: "$inj", z: "tab_heating", type: "inject", name: "Trigger" }],
    });
    expect(patched.isError).toBe(false);
    expect(nodesCalls).toBeGreaterThan(0);
    const node = nodeById(store.get(draftId, "author-a"), refToId(draftId, "$inj"));
    expect(node).toMatchObject({ type: "inject", name: "Trigger", repeat: "", once: false });
  });

  it("allows referenced config-node removal only for an admin caller with force", async () => {
    const { client: stageClient } = await connect(STAGE);
    const started = await callTool(stageClient, "draft_begin");
    const draftId = String(started.json.draft_id);

    const stageForced = await callTool(stageClient, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "remove_node", id: "cfg_mqtt", force: true }],
    });
    expect(stageForced.isError).toBe(true);
    expect(stageForced.json).toMatchObject({
      code: "ERR_TIER_FORBIDDEN",
      details: { required_tier: "admin" },
    });

    const { client: adminClient } = await connect(ADMIN);
    const adminForced = await callTool(adminClient, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "remove_node", id: "cfg_mqtt", force: true }],
    });
    expect(adminForced.isError).toBe(false);
    expect(nodeById(store.get(draftId, "author-a"), "cfg_mqtt")).toBeUndefined();
  });
});
