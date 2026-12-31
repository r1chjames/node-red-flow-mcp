import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import type { FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import type { FlowsResponse, NodeRedNode } from "../../src/nodered/types.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerDraftTools } from "../../src/tools/draft.js";

const AUTHOR: ClientIdentity = { client: "author", tier: "stage" };
const READER: ClientIdentity = { client: "reader", tier: "read" };

function baseFlows(): NodeRedNode[] {
  return [
    { id: "tab_1", type: "tab", label: "Main" },
    {
      id: "n_fn",
      type: "function",
      z: "tab_1",
      name: "Calc",
      func: "return msg;",
      outputs: 1,
      wires: [["n_dbg"]],
      credentials: { token: "SECRET-TOKEN" },
    },
    { id: "n_dbg", type: "debug", z: "tab_1", name: "Debug", wires: [] },
    { id: "cfg_broker", type: "mqtt-broker", name: "Broker", credentials: { password: "SECRET-PASS" } },
  ];
}

let tmp: string;
let store: DraftStore;
let live: FlowsResponse;
let getFlowsCalls: number;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "diff-tools-test-"));
  store = new DraftStore({ dir: join(tmp, "drafts"), sweepIntervalMs: 0, persist: false });
  live = { rev: "rev-1", flows: baseFlows() };
  getFlowsCalls = 0;
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

const fakeClient: FlowSource = {
  getFlows: async () => {
    getFlowsCalls += 1;
    return structuredClone(live);
  },
};

async function connect(identity: ClientIdentity): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar: ToolRegistrar, context: ServerContext) =>
      registerDraftTools(registrar, context, {
        client: fakeClient,
        store,
        protectedFlows: () => new Set(["tab_1"]),
        schemas: {
          get: async (type) =>
            ["function", "debug", "mqtt-broker"].includes(type)
              ? {
                  defaults: {},
                  credentials: [],
                  inputs: 1,
                  outputs: { dynamic: false, count: type === "function" ? 1 : 0 },
                }
              : undefined,
        },
      }),
  });
  const client = new Client({ name: "diff-tools-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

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

describe("draft_diff/draft_export/draft_rebase tools", () => {
  it("registers all stage-tier draft tools", async () => {
    const { client, registry } = await connect(AUTHOR);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "draft_diff",
        "draft_export",
        "draft_rebase",
        "draft_layout",
        "draft_validate",
      ]),
    );
    for (const tool of ["draft_diff", "draft_export", "draft_rebase", "draft_layout", "draft_validate"]) {
      expect(registry.tierOf(tool)).toBe("stage");
    }
    const diffTool = listed.tools.find((tool) => tool.name === "draft_diff");
    expect(diffTool?.inputSchema).toMatchObject({
      type: "object",
      properties: { draft_id: { type: "string" }, format: { type: "string" } },
    });
  });

  it("serves summary, detailed, mermaid and export for a staged draft", async () => {
    const { client } = await connect(AUTHOR);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_1"] });
    const draftId = String(started.json.draft_id);
    const patched = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_fn", fields: { func: "msg.payload = 1;\nreturn msg;" } }],
    });
    expect(patched.isError).toBe(false);

    const summary = await callTool(client, "draft_diff", { draft_id: draftId });
    expect(summary.isError).toBe(false);
    expect(summary.json).toMatchObject({ format: "summary", changed: true, base_rev: "rev-1" });
    const flows = summary.json.flows as Array<Record<string, unknown>>;
    expect(flows[0]?.lines).toEqual(expect.arrayContaining([expect.stringContaining("~ n_fn")]));
    expect(summary.text).not.toContain("SECRET");

    const detailed = await callTool(client, "draft_diff", { draft_id: draftId, format: "detailed" });
    expect(detailed.isError).toBe(false);
    const detailedFlows = detailed.json.flows as Array<{
      modified: Array<{ id: string; fields: Array<{ field: string; diff?: string }> }>;
    }>;
    const funcField = detailedFlows[0]?.modified.find((node) => node.id === "n_fn")?.fields[0];
    expect(funcField?.field).toBe("func");
    expect(funcField?.diff).toContain("+msg.payload = 1;");
    expect(funcField?.diff).toContain(" return msg;");
    expect(detailed.text).not.toContain("SECRET");

    const mermaid = await callTool(client, "draft_diff", { draft_id: draftId, format: "mermaid" });
    expect(mermaid.isError).toBe(false);
    expect(String(mermaid.json.mermaid)).toContain("flowchart LR");
    expect(String(mermaid.json.mermaid)).toContain("class n_n_fn modified");
    expect(mermaid.text).not.toContain("SECRET");

    const beforeExport = getFlowsCalls;
    const exported = await callTool(client, "draft_export", { draft_id: draftId, flow_id: "tab_1" });
    expect(getFlowsCalls).toBe(beforeExport);
    expect(exported.isError).toBe(false);
    expect(exported.json.flow_ids).toEqual(["tab_1"]);
    const nodes = exported.json.flows as Array<Record<string, unknown>>;
    expect(nodes.map((node) => node.id)).toEqual(["tab_1", "n_dbg", "n_fn"]);
    expect(nodes.find((node) => node.id === "n_fn")?.func).toBe("msg.payload = 1;\nreturn msg;");
    expect(exported.text).not.toContain("SECRET");
  });

  it("redacts URL credentials, query tokens and sensitive fields in draft_diff and draft_export", async () => {
    live = {
      rev: "rev-1",
      flows: [
        ...baseFlows(),
        {
          id: "n_http",
          type: "function",
          z: "tab_1",
          name: "Call API",
          func: "return msg;",
          url: "https://u:livepass@api.example.com/v1?token=LIVE-TOKEN&page=1",
          password: "LIVE-FIELD",
          outputs: 1,
          wires: [],
        },
      ],
    };
    const { client } = await connect(AUTHOR);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_1"] });
    const draftId = String(started.json.draft_id);
    const patched = await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [
        {
          op: "update_node",
          id: "n_http",
          fields: {
            url: "https://u:draftpass@api.example.com/v2?token=DRAFT-TOKEN&page=2",
            password: "DRAFT-FIELD",
          },
        },
      ],
    });
    expect(patched.isError).toBe(false);
    const detailed = await callTool(client, "draft_diff", { draft_id: draftId, format: "detailed" });
    expect(detailed.isError).toBe(false);
    const exported = await callTool(client, "draft_export", { draft_id: draftId, flow_id: "tab_1" });
    expect(exported.isError).toBe(false);
    for (const secret of [
      "livepass",
      "draftpass",
      "LIVE-TOKEN",
      "DRAFT-TOKEN",
      "LIVE-FIELD",
      "DRAFT-FIELD",
    ]) {
      expect(detailed.text).not.toContain(secret);
      expect(exported.text).not.toContain(secret);
    }
    const flows = detailed.json.flows as Array<{
      modified: Array<{
        id: string;
        fields: Array<{ field: string; before?: unknown; after?: unknown }>;
      }>;
    }>;
    const httpNode = flows.flatMap((flow) => flow.modified).find((node) => node.id === "n_http");
    const urlField = httpNode?.fields.find((field) => field.field === "url");
    expect(urlField?.after).toBe("https://[redacted]@api.example.com/v2?token=[redacted]&page=2");
    const nodes = exported.json.flows as Array<Record<string, unknown>>;
    const exportedHttp = nodes.find((node) => node.id === "n_http");
    expect(exportedHttp?.url).toBe("https://[redacted]@api.example.com/v2?token=[redacted]&page=2");
    expect(exportedHttp?.password).toBe("[redacted]");
  });

  it("returns ERR_STALE_REV from draft_diff when live rev moved, and rebase clears it", async () => {
    const { client } = await connect(AUTHOR);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_1"] });
    const draftId = String(started.json.draft_id);
    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_fn", fields: { name: "Draft Calc" } }],
    });

    live = { rev: "rev-2", flows: [...baseFlows(), { id: "n_extra", type: "debug", z: "tab_1", wires: [] }] };
    const stale = await callTool(client, "draft_diff", { draft_id: draftId });
    expect(stale.isError).toBe(true);
    expect(stale.json.code).toBe("ERR_STALE_REV");

    const rebased = await callTool(client, "draft_rebase", { draft_id: draftId });
    expect(rebased.isError).toBe(false);
    expect(rebased.json).toMatchObject({ ok: true, rebased: true, base_rev: "rev-2" });
    expect((rebased.json.conflicts as unknown[]).length).toBe(0);

    const after = await callTool(client, "draft_diff", { draft_id: draftId });
    expect(after.isError).toBe(false);
    const afterFlows = after.json.flows as Array<{ added: string[]; modified: Array<{ id: string }> }>;
    expect(afterFlows[0]?.added).toEqual([]);
    expect(afterFlows[0]?.modified.map((node) => node.id)).toEqual(["n_fn"]);
  });

  it("marks protected tabs in draft_diff output from the allowlist", async () => {
    const { client } = await connect(AUTHOR);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_1"] });
    const draftId = String(started.json.draft_id);
    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_fn", fields: { name: "Draft Calc" } }],
    });
    const diff = await callTool(client, "draft_diff", { draft_id: draftId });
    expect(diff.isError).toBe(false);
    const flows = diff.json.flows as Array<{ flow_id: string; protected: boolean }>;
    expect(flows.find((flow) => flow.flow_id === "tab_1")?.protected).toBe(true);
  });

  it("lays out a draft, records replayable ops, and preserves layout across rebase", async () => {
    const { client } = await connect(AUTHOR);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_1"] });
    const draftId = String(started.json.draft_id);

    const laidOut = await callTool(client, "draft_layout", { draft_id: draftId, relayout_all: true });
    expect(laidOut.isError).toBe(false);
    expect(laidOut.json.processed_flow_ids).toEqual(["tab_1"]);
    const placed = laidOut.json.placed_node_ids as string[];
    expect(placed).toEqual(expect.arrayContaining(["n_fn", "n_dbg"]));
    const draft = store.get(draftId, AUTHOR.client);
    const laidFn = draft.flows.find((node) => node.id === "n_fn");
    const laidDbg = draft.flows.find((node) => node.id === "n_dbg");
    expect(typeof laidFn?.x).toBe("number");
    expect((laidFn?.x as number) % 20).toBe(0);
    expect(typeof laidDbg?.y).toBe("number");
    expect(draft.ops.at(-1)).toMatchObject({ tool: "draft_layout", seq: 1 });
    expect(Array.isArray(draft.ops.at(-1)?.ops)).toBe(true);

    const fnX = laidFn?.x;
    live = { rev: "rev-2", flows: [...baseFlows(), { id: "n_extra", type: "debug", z: "tab_1", wires: [] }] };
    const rebased = await callTool(client, "draft_rebase", { draft_id: draftId });
    expect(rebased.isError).toBe(false);
    expect(rebased.json).toMatchObject({ ok: true, rebased: true, base_rev: "rev-2" });
    expect(store.get(draftId, AUTHOR.client).flows.find((node) => node.id === "n_fn")?.x).toBe(fnX);
  });

  it("validates a draft read-only with ok, errors, warnings and blast radius", async () => {
    const { client } = await connect(AUTHOR);
    const started = await callTool(client, "draft_begin", { flow_ids: ["tab_1"] });
    const draftId = String(started.json.draft_id);
    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_fn", fields: { name: "Renamed" } }],
    });
    const beforeSeq = store.get(draftId, AUTHOR.client).seq;
    const valid = await callTool(client, "draft_validate", { draft_id: draftId, deployment_type: "nodes" });
    expect(valid.isError).toBe(false);
    expect(valid.json).toMatchObject({ ok: true, errors: [], deployment_type: "nodes" });
    expect(Array.isArray(valid.json.warnings)).toBe(true);
    expect(valid.json.blast_radius).toMatchObject({
      touched_tab_ids: ["tab_1"],
      protected_tabs: ["tab_1"],
      protected_flow: true,
    });
    expect(store.get(draftId, AUTHOR.client).seq).toBe(beforeSeq);

    await callTool(client, "draft_patch", {
      draft_id: draftId,
      ops: [{ op: "update_node", id: "n_fn", fields: { func: "return (" } }],
    });
    const invalid = await callTool(client, "draft_validate", { draft_id: draftId });
    expect(invalid.isError).toBe(false);
    expect(invalid.json.ok).toBe(false);
    const errors = invalid.json.errors as Array<{ code: string }>;
    expect(errors.some((error) => error.code === "ERR_JS_SYNTAX")).toBe(true);
  });

  it("refuses read-tier callers on all stage draft tools", async () => {
    const { client } = await connect(READER);
    for (const tool of ["draft_diff", "draft_export", "draft_rebase", "draft_layout", "draft_validate"]) {
      const result = await callTool(client, tool, { draft_id: "d1" });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_TIER_FORBIDDEN");
      expect(result.json.required_tier).toBe("stage");
    }
  });
});

describe("src/diff purity", () => {
  it("contains no write calls, network verbs, or mutable client imports", () => {
    const dir = new URL("../../src/diff", import.meta.url).pathname;
    const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    const forbidden: Array<[string, RegExp]> = [
      ["write HTTP verb", /\b(POST|PUT|DELETE|PATCH)\b/],
      ["postFlows", /postFlows/],
      ["patchNode", /patchNode/],
      ["nodered client import", /from\s+["'][^"']*nodered\/client/],
      ["fetch", /\bfetch\s*\(/],
      ["WebSocket", /WebSocket/],
    ];
    for (const name of files) {
      const text = readFileSync(join(dir, name), "utf8");
      for (const [label, pattern] of forbidden) {
        expect(text, `${name} must not contain ${label}`).not.toMatch(pattern);
      }
    }
  });
});
