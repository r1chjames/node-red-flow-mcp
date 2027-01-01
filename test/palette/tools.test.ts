import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import type { NodeSetInfo } from "../../src/nodered/types.js";
import {
  createMcpServer,
  startHttpServer,
  STDIO_IDENTITY,
  type ServerContext,
  type TieredToolDefinition,
} from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAllTools } from "../../src/tools/index.js";
import { registerPaletteTools, resetSharedPaletteCache } from "../../src/tools/palette.js";
import { startMockNodeRed, type MockHandler, type MockNodeRed } from "../mock-nodered.js";

const html = readFileSync(new URL("../fixtures/palette/nodes.html", import.meta.url), "utf8");
const nodeSets = JSON.parse(
  readFileSync(new URL("../fixtures/palette/nodes-list.json", import.meta.url), "utf8"),
) as NodeSetInfo[];

const PALETTE_TOOL_NAMES = ["get_node_schema", "list_node_types"];

let mock: MockNodeRed | undefined;
let tmp: string;
let cleanup: Array<() => Promise<void>> = [];
let savedEnv: Record<string, string | undefined> = {};

function nodesHandler(): MockHandler {
  return (req) => {
    if (req.method === "GET" && req.path === "/settings") return { body: {} };
    if (req.method !== "GET" || req.path !== "/nodes") return { status: 404, body: { message: "no route" } };
    const accept = req.headers.accept;
    if (accept === "application/json") return { body: nodeSets };
    if (accept === "text/html") return { body: html };
    return { status: 415, body: { message: `unexpected accept ${String(accept)}` } };
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "palette-tools-test-"));
  savedEnv = { NODERED_URL: process.env.NODERED_URL, NODERED_TOKEN: process.env.NODERED_TOKEN };
  cleanup = [];
  resetSharedPaletteCache();
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  await mock?.close();
  mock = undefined;
  if (savedEnv.NODERED_URL === undefined) delete process.env.NODERED_URL;
  else process.env.NODERED_URL = savedEnv.NODERED_URL;
  if (savedEnv.NODERED_TOKEN === undefined) delete process.env.NODERED_TOKEN;
  else process.env.NODERED_TOKEN = savedEnv.NODERED_TOKEN;
  rmSync(tmp, { recursive: true, force: true });
});

interface Connected {
  client: Client;
  registry: ToolRegistry;
}

async function connect(): Promise<Connected> {
  mock = await startMockNodeRed(nodesHandler());
  process.env.NODERED_URL = mock.baseUrl;
  process.env.NODERED_TOKEN = "admin-token";
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: registerAllTools,
  });
  const client = new Client({ name: "palette-test-client", version: "0.0.0" });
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

describe("palette tool registration", () => {
  it("registers both palette tools at read tier with zod input schemas", () => {
    const definitions: TieredToolDefinition[] = [];
    const registrar = {
      registerTool: (definition: TieredToolDefinition) => definitions.push(definition),
    };
    const context: ServerContext = {
      identity: STDIO_IDENTITY,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registry: new ToolRegistry(),
    };

    registerPaletteTools(registrar, context);

    expect(definitions.map((definition) => definition.name).sort()).toEqual(PALETTE_TOOL_NAMES);
    for (const definition of definitions) {
      expect(definition.tier).toBe("read");
      expect(definition.inputSchema).toBeDefined();
    }
    const listTypes = definitions.find((definition) => definition.name === "list_node_types");
    expect(Object.keys(listTypes?.inputSchema ?? {}).sort()).toEqual(["category", "module"]);
    const getSchema = definitions.find((definition) => definition.name === "get_node_schema");
    expect(Object.keys(getSchema?.inputSchema ?? {}).sort()).toEqual(["type"]);
  });

  it("advertises both tools with real input schemas through registerAllTools", async () => {
    const { client, registry } = await connect();

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toContain("list_node_types");
    expect(names).toContain("get_node_schema");
    expect(names).toContain("list_flows");
    expect(names).toContain("draft_patch");
    // Every read-tier tool stays read; staged draft tools are stage, deploy tools are deploy.
    const nonRead = new Set([
      "await_deploy",
      "rollback",
      "trigger_inject",
      "install_module",
      "remove_module",
      "set_runtime_state",
    ]);
    for (const tool of listed.tools.filter(
      (candidate) => !candidate.name.startsWith("draft_") && !nonRead.has(candidate.name),
    )) {
      expect(registry.tierOf(tool.name)).toBe("read");
    }
    expect(registry.tierOf("draft_begin")).toBe("stage");
    expect(registry.tierOf("draft_discard")).toBe("stage");
    expect(registry.tierOf("draft_patch")).toBe("stage");
    expect(registry.tierOf("trigger_inject")).toBe("stage");
    expect(registry.tierOf("draft_deploy")).toBe("deploy");
    expect(registry.tierOf("await_deploy")).toBe("deploy");
    expect(registry.tierOf("rollback")).toBe("deploy");
    expect(registry.tierOf("install_module")).toBe("admin");
    expect(registry.tierOf("remove_module")).toBe("admin");
    expect(registry.tierOf("set_runtime_state")).toBe("admin");
    expect(registry.tierOf("set_context")).toBeUndefined();

    const listTool = listed.tools.find((tool) => tool.name === "list_node_types");
    const listSchema = listTool?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(listSchema.type).toBe("object");
    expect(Object.keys(listSchema.properties).sort()).toEqual(["category", "module"]);
    expect(listSchema.properties.module).toMatchObject({ type: "string" });
    expect(listSchema.properties.category).toMatchObject({ type: "string" });
    expect(listSchema.required).toBeUndefined();

    const schemaTool = listed.tools.find((tool) => tool.name === "get_node_schema");
    const schemaInput = schemaTool?.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(Object.keys(schemaInput.properties)).toEqual(["type"]);
    expect(schemaInput.properties.type).toMatchObject({ type: "string" });
    expect(schemaInput.required).toEqual(["type"]);
  });
});

describe("list_node_types", () => {
  it("lists node types with module, category and input/output summary", async () => {
    const { client } = await connect();

    const result = await callTool(client, "list_node_types");
    expect(result.isError).toBe(false);
    expect(result.json.count).toBe(7);
    expect(result.json.modules).toEqual(["node-red", "node-red-contrib-acme"]);
    const types = result.json.node_types as Array<Record<string, unknown>>;
    expect(types.map((entry) => entry.type)).toEqual([
      "acme-config",
      "acme-sensor",
      "function",
      "inject",
      "mqtt in",
      "mqtt-broker",
      "switch",
    ]);
    expect(types.find((entry) => entry.type === "inject")).toEqual({
      type: "inject",
      module: "node-red",
      category: "common",
      inputs: 0,
      outputs: { dynamic: false, count: 1 },
    });
    expect(types.find((entry) => entry.type === "switch")?.outputs).toEqual({ dynamic: true, min: 1 });
    expect(types.find((entry) => entry.type === "acme-sensor")).toMatchObject({
      module: "node-red-contrib-acme",
      category: "devices",
      inputs: 1,
      outputs: { dynamic: false, count: 2 },
    });
  });

  it("filters by module and category and fetches both Accept forms once", async () => {
    const { client } = await connect();

    const byModule = await callTool(client, "list_node_types", { module: "node-red-contrib-acme" });
    expect((byModule.json.node_types as Array<Record<string, unknown>>).map((entry) => entry.type)).toEqual([
      "acme-config",
      "acme-sensor",
    ]);

    const byCategory = await callTool(client, "list_node_types", { category: "config" });
    expect((byCategory.json.node_types as Array<Record<string, unknown>>).map((entry) => entry.type)).toEqual(
      ["acme-config", "mqtt-broker"],
    );

    const empty = await callTool(client, "list_node_types", { module: "not-installed" });
    expect(empty.json.count).toBe(0);

    const nodeRequests = mock?.requests.filter((request) => request.path === "/nodes") ?? [];
    expect(nodeRequests).toHaveLength(2);
    expect(nodeRequests.map((request) => request.headers.accept).sort()).toEqual([
      "application/json",
      "text/html",
    ]);
    for (const request of nodeRequests) {
      expect(request.method).toBe("GET");
      expect(request.headers.authorization).toBe("Bearer admin-token");
      expect(request.headers["node-red-api-version"]).toBe("v2");
    }
  });
});

describe("get_node_schema", () => {
  it("returns the extracted schema for a known type", async () => {
    const { client } = await connect();

    const result = await callTool(client, "get_node_schema", { type: "function" });
    expect(result.isError).toBe(false);
    expect(result.json.type).toBe("function");
    expect(result.json.module).toBe("node-red");
    expect(result.json.category).toBe("function");
    expect(result.json.inputs).toBe(1);
    expect(result.json.outputs).toEqual({ dynamic: true, min: 1 });
    expect(result.json.credentials).toEqual([]);
    expect(result.json.defaults).toMatchObject({
      func: { value: "\nreturn msg;", type: "string", required: false },
      timeout: { value: null, type: "expression", required: false },
      noerr: { value: 0, type: "number", required: true },
    });
    expect(result.json.help_summary).toBe(
      "A JavaScript function to run against the messages being received by the node.",
    );

    const broker = await callTool(client, "get_node_schema", { type: "mqtt-broker" });
    expect(broker.isError).toBe(false);
    expect(broker.json.credentials).toEqual(["password", "user"]);
    expect(broker.json.defaults).toMatchObject({
      tls: { value: null, type: "config", config_type: "tls-config", required: false },
    });
  });

  it("returns ERR_UNKNOWN_NODE_TYPE for an unknown type", async () => {
    const { client } = await connect();

    const result = await callTool(client, "get_node_schema", { type: "not-a-node" });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");
    expect(result.json.message).toContain("not-a-node");
    expect(String(result.json.recovery)).toContain("list_node_types");
    expect(result.json.details).toEqual({ type: "not-a-node" });
  });

  it("returns ERR_SCHEMA_VALIDATION when type is missing", async () => {
    const { client } = await connect();

    const result = await callTool(client, "get_node_schema", {});
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(mock?.requests).toHaveLength(0);
  });
});

describe("palette cache over HTTP", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("loads the palette once for separate and concurrent requests", async () => {
    mock = await startMockNodeRed(nodesHandler());
    const clientsFile = join(tmp, "clients.json");
    writeFileSync(clientsFile, JSON.stringify([{ token: "test-token", client: "test", tier: "read" }]));
    vi.stubEnv("NODERED_URL", mock.baseUrl);
    vi.stubEnv("NODERED_TOKEN", "admin-token");
    vi.stubEnv("MCP_CLIENTS_FILE", clientsFile);
    vi.stubEnv("AUDIT_LOG_PATH", join(tmp, "http-audit.jsonl"));
    const http = await startHttpServer(0, registerAllTools);
    cleanup.push(async () => {
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    });
    const { port } = http.address() as AddressInfo;
    const call = async (): Promise<string> => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_node_schema", arguments: { type: "inject" } },
        }),
      });
      return response.text();
    };

    const bodies = [...(await Promise.all([call(), call()])), await call()];
    for (const body of bodies) expect(body).toContain("inject");
    const htmlFetches = mock.requests.filter(
      (req) => req.path === "/nodes" && req.headers.accept === "text/html",
    );
    expect(htmlFetches).toHaveLength(1);
  });
});
