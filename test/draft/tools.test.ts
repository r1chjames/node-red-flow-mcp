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
import type { FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import type { NodeRedNode } from "../../src/nodered/types.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerDraftTools, type DraftToolsOptions } from "../../src/tools/draft.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/flows/sample-flows.json", import.meta.url), "utf8"),
) as { rev: string; flows: NodeRedNode[] };

const fakeFlowSource: FlowSource = { getFlows: async () => fixture };

const AUTHOR_A: ClientIdentity = { client: "author-a", tier: "stage" };
const AUTHOR_B: ClientIdentity = { client: "author-b", tier: "stage" };
const READER: ClientIdentity = { client: "reader", tier: "read" };

const START = 1_700_000_000_000;

let tmp: string;
let now: number;
let store: DraftStore;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "draft-tools-test-"));
  now = START;
  store = new DraftStore({ dir: join(tmp, "drafts"), now: () => now, sweepIntervalMs: 0 });
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

interface ToolResponse {
  isError: boolean;
  text: string;
  json: Record<string, unknown>;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResponse> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  const text = first && first.type === "text" ? first.text : "";
  return {
    isError: result.isError === true,
    text,
    json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

async function connect(
  identity: ClientIdentity,
  options: DraftToolsOptions = { client: fakeFlowSource, store },
): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar: ToolRegistrar, context: ServerContext) =>
      registerDraftTools(registrar, context, options),
  });
  const client = new Client({ name: "draft-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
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

describe("draft tool registration", () => {
  it("lists draft_begin and draft_discard at stage tier with declared schemas", async () => {
    const { client, registry } = await connect(AUTHOR_A);

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["draft_begin", "draft_discard"]));
    expect(registry.tierOf("draft_begin")).toBe("stage");
    expect(registry.tierOf("draft_discard")).toBe("stage");

    const begin = listed.tools.find((tool) => tool.name === "draft_begin");
    const beginSchema = begin?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(beginSchema.type).toBe("object");
    expect(Object.keys(beginSchema.properties).sort()).toEqual(["description", "flow_ids"]);
    expect(beginSchema.required).toBeUndefined();
    expect(beginSchema.properties.flow_ids).toMatchObject({
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    });
    expect(beginSchema.properties.description).toMatchObject({ type: "string", maxLength: 500 });

    const discard = listed.tools.find((tool) => tool.name === "draft_discard");
    const discardSchema = discard?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(discardSchema.type).toBe("object");
    expect(Object.keys(discardSchema.properties)).toEqual(["draft_id"]);
    expect(discardSchema.properties.draft_id).toMatchObject({ type: "string" });
    expect(discardSchema.required).toEqual(["draft_id"]);
  });
});

describe("draft_begin and draft_discard via tools", () => {
  it("begins a scoped draft for the stage caller and enforces ownership on store reads", async () => {
    const { client } = await connect(AUTHOR_A);

    const result = await callTool(client, "draft_begin", {
      flow_ids: ["tab_heating"],
      description: "bump setpoint",
    });
    expect(result.isError).toBe(false);
    expect(result.json.base_rev).toBe("rev-fixture-1");
    expect(result.json.expires_at).toBe(new Date(START + 60 * 60_000).toISOString());
    expect(result.json.flow_ids).toEqual(["tab_heating"]);
    expect(result.json.description).toBe("bump setpoint");
    const draftId = String(result.json.draft_id);
    expect(draftId).toBeTruthy();

    const draft = store.get(draftId, "author-a");
    expect(draft.owner).toEqual({ client: "author-a", tier: "stage" });
    expect(draft.flow_ids).toEqual(["tab_heating"]);

    expectMcpError(() => store.get(draftId, "author-b"), "ERR_TIER_FORBIDDEN");
  });

  it("refuses read-tier callers on both tools and leaves the store empty", async () => {
    const { client } = await connect(READER);

    for (const tool of ["draft_begin", "draft_discard"]) {
      const result = await callTool(client, tool, tool === "draft_discard" ? { draft_id: "d1" } : {});
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_TIER_FORBIDDEN");
      expect(result.json.required_tier).toBe("stage");
    }
    expect(store.list()).toEqual([]);
  });

  it("isolates drafts across stage clients via tools", async () => {
    const { client: clientA } = await connect(AUTHOR_A);
    const started = await callTool(clientA, "draft_begin");
    expect(started.isError).toBe(false);
    const draftId = String(started.json.draft_id);

    const { client: clientB } = await connect(AUTHOR_B);
    const forbidden = await callTool(clientB, "draft_discard", { draft_id: draftId });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.json.code).toBe("ERR_TIER_FORBIDDEN");
    expect(store.get(draftId, "author-a").draft_id).toBe(draftId);

    const discarded = await callTool(clientA, "draft_discard", { draft_id: draftId });
    expect(discarded.isError).toBe(false);
    expect(discarded.json).toEqual({ draft_id: draftId, discarded: true, existed: true });

    const repeated = await callTool(clientA, "draft_discard", { draft_id: draftId });
    expect(repeated.isError).toBe(false);
    expect(repeated.json.existed).toBe(false);

    const unknown = await callTool(clientA, "draft_discard", { draft_id: "does-not-exist" });
    expect(unknown.isError).toBe(false);
    expect(unknown.json.existed).toBe(false);
  });

  it("validates arguments and unknown flow ids", async () => {
    const { client } = await connect(AUTHOR_A);

    const empty = await callTool(client, "draft_begin", { flow_ids: [] });
    expect(empty.isError).toBe(true);
    expect(empty.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const unknownTab = await callTool(client, "draft_begin", { flow_ids: ["tab_missing"] });
    expect(unknownTab.isError).toBe(true);
    expect(unknownTab.json.code).toBe("ERR_CONFIG_REF_MISSING");

    const missingId = await callTool(client, "draft_discard");
    expect(missingId.isError).toBe(true);
    expect(missingId.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("reports missing NODERED_TOKEN while keeping tools listed", async () => {
    const savedToken = process.env.NODERED_TOKEN;
    try {
      delete process.env.NODERED_TOKEN;
      const { client } = await connect(AUTHOR_A, { store });

      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["draft_begin", "draft_discard"]),
      );

      const result = await callTool(client, "draft_begin");
      expect(result.isError).toBe(true);
      expect(result.text).toContain("NODERED_TOKEN");
    } finally {
      if (savedToken === undefined) delete process.env.NODERED_TOKEN;
      else process.env.NODERED_TOKEN = savedToken;
    }
  });

  it("treats expired drafts as missing and allows a new begin", async () => {
    const { client } = await connect(AUTHOR_A);

    const started = await callTool(client, "draft_begin");
    expect(started.isError).toBe(false);
    const draftId = String(started.json.draft_id);
    const expiresAt = Date.parse(String(started.json.expires_at));

    now = expiresAt + 1;
    const discarded = await callTool(client, "draft_discard", { draft_id: draftId });
    expect(discarded.isError).toBe(false);
    expect(discarded.json.existed).toBe(false);

    const second = await callTool(client, "draft_begin");
    expect(second.isError).toBe(false);
    expect(second.json.base_rev).toBe("rev-fixture-1");
  });

  it("marks a tab with protected: true in draft_diff without an allowlist entry", async () => {
    const flowsWithProtectedTab = fixture.flows.map((node) =>
      node.id === "tab_hot_water" ? { ...node, protected: true } : node,
    );
    const { client } = await connect(AUTHOR_A, {
      client: { getFlows: async () => ({ rev: fixture.rev, flows: flowsWithProtectedTab }) },
      store,
      schemas: {
        get: async (type) =>
          type === "debug"
            ? { defaults: {}, credentials: [], inputs: 1, outputs: { dynamic: false, count: 0 } }
            : undefined,
      },
    });
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_hot_water"] });
    const draftId = String(started.json.draft_id);
    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_hw_debug", fields: { name: "Renamed" } }],
    });
    const diff = await callTool(client, "draft_diff", { draft_id: draftId, format: "summary" });
    expect(diff.isError).toBe(false);
    const flow = (diff.json.flows as Array<Record<string, unknown>>).find(
      (entry) => entry.flow_id === "tab_hot_water",
    );
    expect(flow?.protected).toBe(true);
  });

  it("marks allowlist-protected tabs in draft_validate blast radius and draft_diff", async () => {
    const { client } = await connect(AUTHOR_A, {
      client: fakeFlowSource,
      store,
      protectedFlows: () => new Set(["tab_hot_water"]),
      schemas: {
        get: async (type) =>
          type === "debug"
            ? { defaults: {}, credentials: [], inputs: 1, outputs: { dynamic: false, count: 0 } }
            : undefined,
      },
    });

    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_hot_water"] });
    const draftId = String(started.json.draft_id);
    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_hw_debug", fields: { name: "Renamed" } }],
    });

    const validated = await callTool(client, "draft_validate", { draft_id: draftId });
    expect(validated.isError).toBe(false);
    expect(validated.json.blast_radius).toMatchObject({
      touched_tab_ids: ["tab_hot_water"],
      protected_tabs: ["tab_hot_water"],
      protected_flow: true,
    });

    const diff = await callTool(client, "draft_diff", { draft_id: draftId, format: "summary" });
    expect(diff.isError).toBe(false);
    const flow = (diff.json.flows as Array<Record<string, unknown>>).find(
      (entry) => entry.flow_id === "tab_hot_water",
    );
    expect(flow?.protected).toBe(true);
  });

  it("keeps draft_diff protected when a draft renames an allowlisted tab", async () => {
    const { client } = await connect(AUTHOR_A, {
      client: fakeFlowSource,
      store,
      protectedFlows: () => new Set(["Hot water"]),
      schemas: {
        get: async (type) =>
          type === "debug"
            ? { defaults: {}, credentials: [], inputs: 1, outputs: { dynamic: false, count: 0 } }
            : undefined,
      },
    });

    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_hot_water"] });
    const draftId = String(started.json.draft_id);
    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [
        { op: "update_tab", id: "tab_hot_water", fields: { label: "Solar" } },
        { op: "update_node", id: "n_hw_debug", fields: { name: "Renamed" } },
      ],
    });

    const diff = await callTool(client, "draft_diff", { draft_id: draftId, format: "summary" });
    expect(diff.isError).toBe(false);
    const flow = (diff.json.flows as Array<Record<string, unknown>>).find(
      (entry) => entry.flow_id === "tab_hot_water",
    );
    expect(flow?.protected).toBe(true);
  });
});

describe("draft_validate skipped checks", () => {
  // n_broken already has a broken broker reference in the live flows; the draft does not touch it.
  const flows = [
    { id: "tab_1", type: "tab", label: "One" },
    { id: "n_broken", type: "mqtt in", z: "tab_1", broker: "gone", topic: "a", wires: [[]] },
  ];
  const schemas = {
    get: async () => ({
      defaults: { broker: { type: "config", config_type: "mqtt-broker" } },
      credentials: [],
    }),
  };

  async function validate(
    getFlows: () => Promise<{ rev: string; flows: typeof flows }>,
    overrides: Partial<DraftToolsOptions> = {},
  ): Promise<{ ok: boolean; warnings: Array<{ code: string; message: string }> }> {
    let begun = false;
    const source = {
      getFlows: async () => {
        if (begun) return getFlows();
        begun = true;
        return { rev: "r1", flows };
      },
    };
    const { client } = await connect(AUTHOR_A, {
      client: source,
      store,
      schemas,
      ...overrides,
    } as DraftToolsOptions);
    const { json } = await callTool(client, "draft_begin", {});
    const result = await callTool(client, "draft_validate", { draft_id: String(json.draft_id) });
    return result.json as unknown as Awaited<ReturnType<typeof validate>>;
  }

  it("accepts a draft that leaves a broken live node alone", async () => {
    const result = await validate(async () => ({ rev: "r1", flows }));
    expect(result.ok).toBe(true);
    expect(result.warnings.map((warning) => warning.code)).toContain("pre_existing_error");
    expect(result.warnings.map((warning) => warning.code)).not.toContain("baseline_unavailable");
  });

  it("says so when the live flows cannot be read", async () => {
    const result = await validate(async () => {
      throw new Error("fetch failed");
    });
    expect(result.ok).toBe(false);
    expect(result.warnings[0]).toMatchObject({
      code: "baseline_unavailable",
      message: expect.stringContaining("fetch failed") as string,
    });
  });

  it("points at draft_rebase when the live flows have changed", async () => {
    const result = await validate(async () => ({ rev: "r2", flows }));
    expect(result.warnings[0]).toMatchObject({
      code: "baseline_unavailable",
      message: expect.stringContaining("draft_rebase") as string,
      base_rev: "r1",
      live_rev: "r2",
    });
  });

  it("says so when the palette cannot be read", async () => {
    const result = await validate(async () => ({ rev: "r1", flows }), {
      schemas: {
        get: async () => {
          throw new Error("palette down");
        },
      },
    });
    expect(result.warnings[0]).toMatchObject({
      code: "palette_unavailable",
      message: expect.stringContaining("palette down") as string,
    });
  });
});
