import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import type { NodeRedNode } from "../../src/nodered/types.js";
import {
  createMcpServer,
  startHttpServer,
  STDIO_IDENTITY,
  type ServerContext,
  type TieredToolDefinition,
} from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAllTools } from "../../src/tools/index.js";
import { registerInspectTools, type InspectToolsOptions } from "../../src/tools/inspect.js";
import { startMockNodeRed, type MockHandler, type MockNodeRed } from "../mock-nodered.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/flows/sample-flows.json", import.meta.url), "utf8"),
) as { rev: string; flows: NodeRedNode[] };

const PASSWORD_CREDENTIAL_KEYS: Record<string, string[]> = {
  "mqtt-broker": ["password"],
  "tls-config": ["key", "pfx", "passphrase"],
  server: ["token"],
};
function credentialEndpoint(nodes: NodeRedNode[], type: string, id: string): Record<string, unknown> {
  const node = nodes.find((candidate) => candidate.id === id && candidate.type === type);
  const credentials = node?.credentials;
  if (credentials === null || typeof credentials !== "object" || Array.isArray(credentials)) return {};
  const response: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(credentials as Record<string, unknown>)) {
    if ((PASSWORD_CREDENTIAL_KEYS[type] ?? []).includes(key)) {
      response[`has_${key}`] = value !== null && value !== undefined && value !== "";
    } else {
      response[key] = value ?? "";
    }
  }
  return response;
}

const INSPECT_TOOL_NAMES = [
  "get_context",
  "get_diagnostics",
  "get_flow",
  "get_node",
  "get_runtime_state",
  "get_settings",
  "list_config_nodes",
  "list_flows",
  "search",
];

const SECRET_VALUES = [
  "mqtt-user-secret",
  "mqtt-pass-secret",
  "TLS-CERT-SECRET",
  "TLS-KEY-SECRET",
  "CA-SECRET-VALUE",
  "CREDENTIAL-SECRET-VALUE",
  "HASHED-PASSWORD-VALUE",
  "HTTP-NODE-PASS-VALUE",
  "GLOBAL-API-KEY-VALUE",
  "MEMBER-CRED-SECRET",
  "AKIA-ACCESS-KEY-VALUE",
  "u:secret@h",
  "p@ss",
  "ss@host",
  "x:secret@h2",
  "QUERY-SECRET",
];

const settingsPayload = {
  httpAdminRoot: "",
  uiPort: 1880,
  credentialSecret: "CREDENTIAL-SECRET-VALUE",
  adminAuth: {
    type: "credentials",
    users: [{ username: "admin", password: "HASHED-PASSWORD-VALUE" }],
  },
  httpNodeAuth: { user: "nodeuser", pass: "HTTP-NODE-PASS-VALUE" },
  functionGlobalContext: {
    apiKey: "GLOBAL-API-KEY-VALUE",
    accessKey: "AKIA-ACCESS-KEY-VALUE",
    connectionString: "postgres://u:secret@h/db",
    endpoint: "postgres://u:secret@h/db",
    urlWithPrefix: "primary=postgres://u:secret@h/db",
    twoUrls: "postgres://u:secret@h/db mysql://x:secret@h2/db",
    atInUserinfo: "postgres://user:p@ss@host/db",
    signedUrl: "https://h/p?token=QUERY-SECRET&page=2",
    safeValue: "ok",
  },
  editorTheme: { projects: { enabled: false } },
};

const diagnosticsPayload = { version: "5.0.10", nodejs: "22.19.0", memory: { rss: 123 } };

function standardHandler(state = fixture): MockHandler {
  const liveFlows = state.flows.map((node) => {
    const liveNode = { ...node };
    delete liveNode.credentials;
    return liveNode;
  });
  return (req) => {
    if (req.method === "GET" && req.path === "/flows") return { body: { rev: state.rev, flows: liveFlows } };
    if (req.method === "GET" && req.path === "/settings") return { body: settingsPayload };
    if (req.method === "GET" && req.path === "/diagnostics") return { body: diagnosticsPayload };
    if (req.method === "GET" && req.path === "/flows/state") return { body: { state: "start" } };
    if (req.path === "/context/global") return { body: { counter: 3 } };
    if (req.path === "/context/flow/tab_heating") return { body: { tank: 55 } };
    if (req.path === "/context/flow/tab_heating/tank") return { body: 55 };
    if (req.path === "/context/node/n_eval/seen") return { body: true };
    if (req.method === "GET") {
      const match = req.path.match(/^\/credentials\/([^/]+)\/([^/]+)$/);
      if (match) {
        const type = decodeURIComponent(match[1]);
        const id = decodeURIComponent(match[2]);
        return { body: credentialEndpoint(state.flows, type, id) };
      }
    }
    return { status: 404, body: { message: "no mock route" } };
  };
}

let mock: MockNodeRed | undefined;
let tmp: string;
let cleanup: Array<() => Promise<void>> = [];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "inspect-test-"));
  savedEnv = { NODERED_URL: process.env.NODERED_URL, NODERED_TOKEN: process.env.NODERED_TOKEN };
  cleanup = [];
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

async function connect(handler: MockHandler, options?: InspectToolsOptions): Promise<Connected> {
  mock = await startMockNodeRed(handler);
  process.env.NODERED_URL = mock.baseUrl;
  process.env.NODERED_TOKEN = "admin-token";
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar, context) =>
      registerInspectTools(registrar, context, {
        protectedTabs: () => new Set(),
        ...(options ?? {}),
      }),
  });
  const client = new Client({ name: "inspect-test-client", version: "0.0.0" });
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

describe("inspect tool registration", () => {
  it("registers every inspect tool at read tier with a zod input schema", () => {
    const definitions: TieredToolDefinition[] = [];
    const registrar = {
      registerTool: (definition: TieredToolDefinition) => definitions.push(definition),
    };
    const context: ServerContext = {
      identity: STDIO_IDENTITY,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registry: new ToolRegistry(),
    };

    registerInspectTools(registrar, context);

    expect(definitions.map((definition) => definition.name).sort()).toEqual(INSPECT_TOOL_NAMES);
    for (const definition of definitions) {
      expect(definition.tier).toBe("read");
      expect(definition.inputSchema).toBeDefined();
    }
    const getFlow = definitions.find((definition) => definition.name === "get_flow");
    expect(Object.keys(getFlow?.inputSchema ?? {}).sort()).toEqual(["format", "id"]);
    const getContext = definitions.find((definition) => definition.name === "get_context");
    expect(Object.keys(getContext?.inputSchema ?? {}).sort()).toEqual(["id", "key", "scope"]);
  });

  it("advertises all inspect tools via tools/list at read tier", async () => {
    const { client, registry } = await connect(standardHandler());

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(INSPECT_TOOL_NAMES);
    for (const tool of listed.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(registry.tierOf(tool.name)).toBe("read");
    }
  });

  it("registers deploy tools through registerAllTools at deploy tier and forbids stage/read callers", async () => {
    const identities: ClientIdentity[] = [
      { client: "stager", tier: "stage" },
      { client: "reader", tier: "read" },
    ];
    for (const identity of identities) {
      const registry = new ToolRegistry();
      const server = createMcpServer({
        identity,
        registry,
        audit: new AuditLog(join(tmp, "audit.jsonl")),
        registerTools: (registrar, context) => registerAllTools(registrar, context),
      });
      const client = new Client({ name: "inspect-test-client", version: "0.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      cleanup.push(async () => {
        await client.close();
        await server.close();
      });

      expect(registry.tierOf("draft_deploy")).toBe("deploy");
      expect(registry.tierOf("await_deploy")).toBe("deploy");
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["draft_deploy", "await_deploy"]),
      );

      const deploy = await callTool(client, "draft_deploy", { draft_id: "draft-1", note: "test" });
      expect(deploy.isError).toBe(true);
      expect(deploy.json.code).toBe("ERR_TIER_FORBIDDEN");
      const awaitResult = await callTool(client, "await_deploy", { deploy_id: "deploy-1" });
      expect(awaitResult.isError).toBe(true);
      expect(awaitResult.json.code).toBe("ERR_TIER_FORBIDDEN");
    }
  });

  it("advertises each tool's real zod input schema in tools/list", async () => {
    const { client } = await connect(standardHandler());

    const listed = await client.listTools();
    const getFlow = listed.tools.find((tool) => tool.name === "get_flow");
    const schema = getFlow?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["format", "id"]);
    expect(schema.properties.id).toMatchObject({ type: "string" });
    expect(schema.properties.format).toMatchObject({
      type: "string",
      enum: ["outline", "graph", "json"],
    });
    expect(schema.required).toEqual(["id"]);

    const getSettings = listed.tools.find((tool) => tool.name === "get_settings");
    expect(getSettings?.inputSchema).toMatchObject({ type: "object", properties: {} });
  });
});

describe("list_flows", () => {
  it("lists tabs and subflows with counts, disabled filter and protected flag", async () => {
    const { client } = await connect(standardHandler(), {
      protectedTabs: () => new Set(["tab_heating"]),
    });

    const result = await callTool(client, "list_flows");
    expect(result.isError).toBe(false);
    const flows = result.json.flows as Array<Record<string, unknown>>;
    expect(flows.map((flow) => flow.id)).toEqual(["sf_util", "tab_heating", "tab_hot_water"]);
    expect(result.json.count).toBe(3);

    const heating = flows.find((flow) => flow.id === "tab_heating");
    expect(heating).toMatchObject({
      label: "Heating",
      disabled: false,
      protected: true,
      nodeCount: 5,
    });
    expect(String(heating?.summary)).toContain("protected");

    const subflow = flows.find((flow) => flow.id === "sf_util");
    expect(subflow).toMatchObject({ label: "Utility", nodeCount: 1, protected: false });

    const hotWater = flows.find((flow) => flow.id === "tab_hot_water");
    expect(hotWater).toMatchObject({ nodeCount: 5, protected: false });
  });

  it("includes disabled flows only when include_disabled is true", async () => {
    const { client } = await connect(standardHandler());

    const result = await callTool(client, "list_flows", { include_disabled: true });
    const flows = result.json.flows as Array<Record<string, unknown>>;
    expect(flows.map((flow) => flow.id)).toEqual(["sf_util", "tab_heating", "tab_hot_water", "tab_old"]);
    expect(flows.find((flow) => flow.id === "tab_old")).toMatchObject({
      label: "Old experiments",
      disabled: true,
      nodeCount: 1,
    });
    expect(flows.find((flow) => flow.id === "tab_heating")?.protected).toBe(false);
  });
});

describe("get_flow", () => {
  it("returns a deterministic outline in wire order regardless of input order", async () => {
    const { client } = await connect(standardHandler());
    const first = await callTool(client, "get_flow", { id: "tab_heating" });
    expect(first.isError).toBe(false);
    expect(first.json.format).toBe("outline");
    expect(first.json.flow).toMatchObject({ id: "tab_heating", label: "Heating" });
    const nodes = first.json.nodes as Array<Record<string, unknown>>;
    expect(nodes.map((node) => node.id)).toEqual([
      "n_in_flow",
      "n_eval",
      "n_switch",
      "n_out_on",
      "n_out_off",
    ]);
    expect(nodes[0]).toMatchObject({ type: "mqtt in", key: { topic: "heating/flow/temp" } });
    expect(nodes[1]).toMatchObject({ type: "function", key: { func_lines: 5 } });
    expect(nodes[2].out).toEqual([
      { port: 0, to: ["n_out_on"] },
      { port: 1, to: ["n_out_off"] },
    ]);

    await mock?.close();
    mock = undefined;
    const reversed = { rev: fixture.rev, flows: [...fixture.flows].reverse() };
    const { client: client2 } = await connect(standardHandler(reversed));
    const second = await callTool(client2, "get_flow", { id: "tab_heating" });
    const secondNodes = second.json.nodes as Array<Record<string, unknown>>;
    expect(secondNodes.map((node) => node.id)).toEqual(nodes.map((node) => node.id));
  });

  it("returns graph adjacency including multi-port wires", async () => {
    const { client } = await connect(standardHandler());
    const result = await callTool(client, "get_flow", { id: "tab_heating", format: "graph" });
    expect(result.isError).toBe(false);
    const lines = result.json.lines as string[];
    expect(lines).toEqual([
      "n_in_flow --> n_eval",
      "n_eval --> n_switch",
      "n_switch --> n_out_on",
      "n_switch(1) --> n_out_off",
    ]);
    expect(result.json.edges).toContainEqual({ from: "n_switch", port: 1, to: "n_out_off" });
  });

  it("returns raw tab and member nodes for json format with credentials stripped everywhere", async () => {
    const { client } = await connect(standardHandler());
    const result = await callTool(client, "get_flow", { id: "tab_hot_water", format: "json" });
    expect(result.isError).toBe(false);
    const flow = result.json.flow as Record<string, unknown>;
    expect(flow).toMatchObject({
      id: "tab_hot_water",
      label: "Hot water",
      info: "Domestic hot water tank",
      environment: ["TANK_LIMIT"],
      locked: true,
    });
    const nodes = result.json.nodes as Array<Record<string, unknown>>;
    expect(nodes.map((node) => node.id)).toEqual([
      "n_ha",
      "n_hw_debug",
      "n_link_in",
      "n_link_out",
      "n_sf_inst",
    ]);
    for (const node of nodes) expect(Object.hasOwn(node, "credentials")).toBe(false);
    for (const secret of SECRET_VALUES) expect(result.text).not.toContain(secret);
  });

  it("includes link out -> link in adjacency in graph, outline and get_node", async () => {
    const { client } = await connect(standardHandler());

    const graph = await callTool(client, "get_flow", { id: "tab_hot_water", format: "graph" });
    expect(graph.json.lines).toContain("n_link_out --> n_link_in");
    expect(graph.json.edges).toContainEqual({ from: "n_link_out", port: 0, to: "n_link_in" });

    const outline = await callTool(client, "get_flow", { id: "tab_hot_water" });
    const linkOut = (outline.json.nodes as Array<Record<string, unknown>>).find(
      (node) => node.id === "n_link_out",
    );
    expect(linkOut?.out).toEqual([{ port: 0, to: ["n_link_in"] }]);

    const linkNode = await callTool(client, "get_node", { id: "n_link_out" });
    expect(linkNode.json.out_wires).toEqual([{ port: 0, to: ["n_link_in"] }]);
    const linkIn = await callTool(client, "get_node", { id: "n_link_in" });
    expect(linkIn.json.in_wires).toEqual([{ from: "n_link_out", port: 0 }]);
  });

  it("returns ERR_CONFIG_REF_MISSING for an unknown flow id", async () => {
    const { client } = await connect(standardHandler());
    const result = await callTool(client, "get_flow", { id: "tab_missing" });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_CONFIG_REF_MISSING");
  });
});

describe("get_node", () => {
  it("flags credential keys as set/not set and never emits credential values", async () => {
    const { client } = await connect(standardHandler());

    const mqtt = await callTool(client, "get_node", { id: "cfg_mqtt" });
    expect(mqtt.isError).toBe(false);
    expect(mqtt.json.credentials_set).toEqual({ user: true, password: true });
    expect(Object.hasOwn(mqtt.json.config as object, "credentials")).toBe(false);
    expect(mqtt.json.referenced_configs).toContainEqual({
      field: "tls",
      id: "cfg_tls",
      type: "tls-config",
      name: "Cluster TLS",
    });
    for (const secret of SECRET_VALUES) {
      expect(mqtt.text).not.toContain(secret);
      expect(JSON.stringify(mqtt.json)).not.toContain(secret);
    }

    const ha = await callTool(client, "get_node", { id: "cfg_ha" });
    expect(ha.json.credentials_set).toEqual({ token: false });
  });

  it("reports wires and referenced config nodes for a flow node", async () => {
    const { client } = await connect(standardHandler());

    const node = await callTool(client, "get_node", { id: "n_in_flow" });
    expect(node.isError).toBe(false);
    expect(node.json.flow).toMatchObject({ id: "tab_heating", label: "Heating" });
    expect(node.json.in_wires).toEqual([]);
    expect(node.json.out_wires).toEqual([{ port: 0, to: ["n_eval"] }]);
    expect(node.json.referenced_configs).toEqual([
      { field: "broker", id: "cfg_mqtt", type: "mqtt-broker", name: "Mosquitto" },
    ]);
  });

  it("returns ERR_CONFIG_REF_MISSING for an unknown node id", async () => {
    const { client } = await connect(standardHandler());
    const result = await callTool(client, "get_node", { id: "n_missing" });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_CONFIG_REF_MISSING");
  });
});

describe("list_config_nodes", () => {
  it("computes ref_count and credential flags without leaking secrets", async () => {
    const { client } = await connect(standardHandler());

    const result = await callTool(client, "list_config_nodes");
    expect(result.isError).toBe(false);
    const configs = result.json.config_nodes as Array<Record<string, unknown>>;
    expect(configs.map((config) => config.id)).toEqual(["cfg_ha", "cfg_mqtt", "cfg_tls", "cfg_unused"]);
    const byId = new Map(configs.map((config) => [config.id, config]));
    expect(byId.get("cfg_mqtt")).toMatchObject({
      type: "mqtt-broker",
      name: "Mosquitto",
      ref_count: 2,
      credentials_set: { user: true, password: true },
    });
    expect(byId.get("cfg_tls")).toMatchObject({ ref_count: 1 });
    expect(byId.get("cfg_ha")).toMatchObject({ ref_count: 1, credentials_set: { token: false } });
    expect(byId.get("cfg_unused")).toMatchObject({ ref_count: 0, credentials_set: {} });

    for (const secret of SECRET_VALUES) expect(result.text).not.toContain(secret);
  });

  it("filters by config type", async () => {
    const { client } = await connect(standardHandler());
    const result = await callTool(client, "list_config_nodes", { type: "mqtt-broker" });
    const configs = result.json.config_nodes as Array<Record<string, unknown>>;
    expect(configs.map((config) => config.id)).toEqual(["cfg_mqtt"]);
  });
});

describe("search", () => {
  it("finds matches in function bodies, names and topics with snippets", async () => {
    const { client } = await connect(standardHandler());

    const body = await callTool(client, "search", { query: "relay calc" });
    expect(body.isError).toBe(false);
    expect(body.json.count).toBe(1);
    const match = (body.json.matches as Array<Record<string, unknown>>)[0];
    expect(match).toMatchObject({ id: "n_eval", type: "function", matched_fields: ["func"] });
    expect(String((match.snippets as Record<string, string>).func)).toContain("immersion relay calc");

    const topic = await callTool(client, "search", { query: "heating/relay/on" });
    expect((topic.json.matches as Array<Record<string, unknown>>).map((entry) => entry.id)).toEqual([
      "n_out_on",
    ]);

    const multiline = await callTool(client, "search", { query: "/return msg/" });
    const lines = (multiline.json.matches as Array<Record<string, unknown>>).map(
      (entry) => (entry.snippets as Record<string, string>).func,
    );
    expect(lines).toEqual(["return msg;", "return msg;"]);

    const spanning = await callTool(client, "search", { query: "/foo[\\s\\S]*omega/" });
    const spanningMatch = (spanning.json.matches as Array<Record<string, unknown>>)[0];
    expect(spanningMatch?.id).toBe("n_eval");
    expect((spanningMatch?.snippets as Record<string, string>).func).toBe("// foo start");
  });

  it("supports regex queries, type and flow filters, and rejects bad regex", async () => {
    const { client } = await connect(standardHandler());

    const regex = await callTool(client, "search", { query: "/heating\\/(flow|relay)/" });
    expect((regex.json.matches as Array<Record<string, unknown>>).map((entry) => entry.id)).toEqual([
      "n_in_flow",
      "n_out_on",
    ]);

    const typed = await callTool(client, "search", { query: "surplus", type: "switch" });
    expect((typed.json.matches as Array<Record<string, unknown>>).map((entry) => entry.id)).toEqual([
      "n_switch",
    ]);

    const scoped = await callTool(client, "search", { query: "tank", flow: "tab_hot_water" });
    expect((scoped.json.matches as Array<Record<string, unknown>>).map((entry) => entry.id)).toEqual([
      "n_ha",
      "n_hw_debug",
    ]);

    const sticky = await callTool(client, "search", { query: "/heating/y" });
    expect((sticky.json.matches as Array<Record<string, unknown>>).map((entry) => entry.id)).toEqual([
      "n_in_flow",
      "n_out_on",
    ]);
    const stickyAgain = await callTool(client, "search", { query: "/heating/y" });
    expect(stickyAgain.json.matches).toEqual(sticky.json.matches);

    const secrets = await callTool(client, "search", { query: "secret" });
    expect(secrets.json.count).toBe(0);

    const catastrophic = await callTool(client, "search", { query: "/(a+)+$/" });
    expect(catastrophic.isError).toBe(true);
    expect(catastrophic.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(catastrophic.text).toContain("too complex");

    for (const query of ["/((a+))+$/", "/(((a+)))+/", "/(a|a)*$/", "/(a|aa)+$/"]) {
      const found = await callTool(client, "search", { query });
      expect(found.isError).toBe(true);
      expect(found.json.code).toBe("ERR_SCHEMA_VALIDATION");
      expect(found.text).toContain("too complex");
    }

    const harmless = await callTool(client, "search", { query: "/(heating|relay)/" });
    expect(harmless.isError).toBe(false);
    expect((harmless.json.matches as Array<Record<string, unknown>>).length).toBeGreaterThan(0);

    const backreference = await callTool(client, "search", { query: "/(a)\\1/" });
    expect(backreference.isError).toBe(true);
    expect(backreference.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const invalid = await callTool(client, "search", { query: "/[unclosed/" });
    expect(invalid.isError).toBe(true);
    expect(invalid.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("times out pathological regex searches without blocking /healthz", async () => {
    const clientsFile = join(tmp, "clients.json");
    writeFileSync(clientsFile, JSON.stringify([{ token: "test-token", client: "test", tier: "read" }]));
    process.env.MCP_CLIENTS_FILE = clientsFile;
    process.env.AUDIT_LOG_PATH = join(tmp, "server-audit.jsonl");
    const http = await startHttpServer(0);
    cleanup.push(async () => {
      await new Promise((resolve) => http.close(resolve));
      delete process.env.MCP_CLIENTS_FILE;
      delete process.env.AUDIT_LOG_PATH;
    });
    const { port } = http.address() as AddressInfo;

    const state = {
      rev: fixture.rev,
      flows: [
        ...fixture.flows,
        { id: "n_slow", type: "function", z: "tab_heating", func: "a".repeat(20_000) },
      ],
    };
    const { client } = await connect(standardHandler(state));

    const started = Date.now();
    const pending = callTool(client, "search", { query: "/a*a*a*a*a*a*a*a*a*a*a*a*a*b/" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(500),
    });
    expect(health.status).toBe(200);
    const timedOut = await pending;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(timedOut.isError).toBe(true);
    expect(timedOut.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(timedOut.text).toContain("timed out");
  });
});

describe("get_settings", () => {
  it("strips secrets while keeping safe settings", async () => {
    const { client } = await connect(standardHandler());

    const result = await callTool(client, "get_settings");
    expect(result.isError).toBe(false);
    const settings = result.json.settings as Record<string, unknown>;
    expect(settings.httpAdminRoot).toBe("");
    expect(settings.uiPort).toBe(1880);
    expect(settings.editorTheme).toEqual({ projects: { enabled: false } });
    expect(settings.functionGlobalContext).toEqual({
      apiKey: "[redacted]",
      accessKey: "[redacted]",
      connectionString: "[redacted]",
      endpoint: "postgres://[redacted]@h/db",
      urlWithPrefix: "primary=postgres://[redacted]@h/db",
      twoUrls: "postgres://[redacted]@h/db mysql://[redacted]@h2/db",
      atInUserinfo: "postgres://[redacted]@host/db",
      signedUrl: "https://h/p?token=[redacted]&page=2",
      safeValue: "ok",
    });
    expect(settings.adminAuth).toBe("[redacted]");
    expect(settings.httpNodeAuth).toBe("[redacted]");
    expect(settings.credentialSecret).toBe("[redacted]");
    for (const secret of SECRET_VALUES) expect(result.text).not.toContain(secret);
  });
});

describe("context, diagnostics and runtime state", () => {
  it("reads global, flow and node context", async () => {
    const { client } = await connect(standardHandler());

    const global = await callTool(client, "get_context", { scope: "global" });
    expect(global.json).toMatchObject({ scope: "global", value: { counter: 3 } });

    const flow = await callTool(client, "get_context", { scope: "flow", id: "tab_heating" });
    expect(flow.json).toMatchObject({ scope: "flow", id: "tab_heating", value: { tank: 55 } });

    const key = await callTool(client, "get_context", {
      scope: "flow",
      id: "tab_heating",
      key: "tank",
    });
    expect(key.json).toMatchObject({ scope: "flow", id: "tab_heating", key: "tank", value: 55 });

    const node = await callTool(client, "get_context", { scope: "node", id: "n_eval", key: "seen" });
    expect(node.json).toMatchObject({ scope: "node", id: "n_eval", key: "seen", value: true });

    const missingId = await callTool(client, "get_context", { scope: "flow", key: "tank" });
    expect(missingId.isError).toBe(true);
    expect(missingId.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("returns diagnostics and runtime state with live rev", async () => {
    const { client } = await connect(standardHandler());

    const diagnostics = await callTool(client, "get_diagnostics");
    expect(diagnostics.isError).toBe(false);
    expect(diagnostics.json).toMatchObject({ version: "5.0.10", nodejs: "22.19.0" });

    const state = await callTool(client, "get_runtime_state");
    expect(state.isError).toBe(false);
    expect(state.json).toEqual({ state: "start", rev: "rev-fixture-1" });
  });
});

describe("error surfacing", () => {
  it("returns UpstreamError and McpError from the client as isError results, never throws", async () => {
    const { client } = await connect((req) => {
      if (req.path === "/flows") return { status: 500, body: { message: "boom" } };
      if (req.path === "/diagnostics") return { status: 503, body: "service unavailable" };
      if (req.path === "/settings") return { status: 404, body: { message: "missing" } };
      return { status: 404, body: { message: "no route" } };
    });

    const flows = await callTool(client, "list_flows");
    expect(flows.isError).toBe(true);
    expect(flows.json).toMatchObject({ upstream: true, status: 500, method: "GET", path: "/flows" });
    expect(flows.text).toContain("upstream unavailable");

    const diagnostics = await callTool(client, "get_diagnostics");
    expect(diagnostics.isError).toBe(true);
    expect(diagnostics.json).toMatchObject({ upstream: true, status: 503 });
    expect(diagnostics.text).toContain("503");

    const settings = await callTool(client, "get_settings");
    expect(settings.isError).toBe(true);
    expect(settings.json).toMatchObject({ upstream: true, status: 404 });
    expect(settings.text).toContain("not found");
  });

  it("names NODERED_TOKEN when Node-RED needs a login, while keeping tools listed", async () => {
    mock = await startMockNodeRed(() => ({ status: 401, body: {} }));
    process.env.NODERED_URL = mock.baseUrl;
    delete process.env.NODERED_TOKEN;
    const registry = new ToolRegistry();
    const server = createMcpServer({
      identity: STDIO_IDENTITY,
      registry,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registerTools: (registrar, context) => registerAllTools(registrar, context),
    });
    const client = new Client({ name: "inspect-test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
      [
        ...INSPECT_TOOL_NAMES,
        "get_node_schema",
        "list_node_types",
        "get_debug",
        "get_status",
        "watch",
        "trace_message",
        "get_logs",
        "draft_begin",
        "draft_discard",
        "draft_patch",
        "draft_diff",
        "draft_export",
        "draft_rebase",
        "draft_layout",
        "draft_validate",
        "list_snapshots",
        "draft_deploy",
        "await_deploy",
        "rollback",
        "trigger_inject",
        "install_module",
        "remove_module",
        "set_runtime_state",
      ].sort(),
    );

    const result = await callTool(client, "list_flows");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("NODERED_TOKEN");
  });
});

describe("read redaction", () => {
  const SECRETS = [
    "svc-user",
    "svc-pass",
    "URL-TOKEN",
    "FIELD-PASSWORD",
    "HEADER-SECRET",
    "fn-pass",
    "FN-QUERY-KEY",
    "CTX-TOKEN",
    "ctx-pass",
    "CTX-API-SECRET",
  ];

  function leakingHandler(): MockHandler {
    const base = standardHandler({
      rev: fixture.rev,
      flows: [
        ...fixture.flows,
        { id: "tab_leak", type: "tab", label: "Leaky" },
        {
          id: "n_http",
          type: "http request",
          z: "tab_leak",
          name: "Call API",
          url: "https://svc-user:svc-pass@api.example.com/v1?token=URL-TOKEN&page=2",
          password: "FIELD-PASSWORD",
          headers: { authorization: "Bearer HEADER-SECRET", "x-trace": "trace-1" },
          func: 'const u = "https://fn-user:fn-pass@fn.example.com/x?api_key=FN-QUERY-KEY";\nreturn msg;',
          wires: [],
        },
      ],
    });
    return (req) => {
      if (req.path === "/context/global/endpoint") {
        return { body: JSON.stringify("https://ctx-user:ctx-pass@ctx.example.com/x?token=CTX-TOKEN") };
      }
      if (req.path === "/context/node/n_eval/apiKey") {
        return { body: JSON.stringify("CTX-API-SECRET") };
      }
      return base(req);
    };
  }

  it("get_node redacts URL credentials, query tokens and sensitive field names", async () => {
    const { client } = await connect(leakingHandler());
    const node = await callTool(client, "get_node", { id: "n_http" });
    expect(node.isError).toBe(false);
    expect(node.json.config).toMatchObject({
      url: "https://[redacted]@api.example.com/v1?token=[redacted]&page=2",
      password: "[redacted]",
      headers: { authorization: "[redacted]", "x-trace": "trace-1" },
    });
    expect(String((node.json.config as Record<string, unknown>).func)).toContain(
      "https://[redacted]@fn.example.com/x?api_key=[redacted]",
    );
    for (const secret of SECRETS) expect(node.text).not.toContain(secret);
  });

  it("get_flow redacts json and outline config values", async () => {
    const { client } = await connect(leakingHandler());
    const json = await callTool(client, "get_flow", { id: "tab_leak", format: "json" });
    expect(json.isError).toBe(false);
    for (const secret of SECRETS) expect(json.text).not.toContain(secret);
    expect(json.text).toContain("https://[redacted]@api.example.com/v1?token=[redacted]&page=2");

    const outline = await callTool(client, "get_flow", { id: "tab_leak" });
    expect(outline.isError).toBe(false);
    const entry = (outline.json.nodes as Array<Record<string, unknown>>).find((n) => n.id === "n_http");
    expect((entry?.key as Record<string, unknown>).url).toBe(
      "https://[redacted]@api.example.com/v1?token=[redacted]&page=2",
    );
  });

  it("search redacts snippets for substring and regex queries", async () => {
    const { client } = await connect(leakingHandler());
    const substring = await callTool(client, "search", { query: "fn.example.com" });
    expect(substring.isError).toBe(false);
    expect(substring.text).toContain("[redacted]");
    for (const secret of SECRETS) expect(substring.text).not.toContain(secret);

    const regex = await callTool(client, "search", { query: "/fn\\.example\\.com/" });
    expect(regex.isError).toBe(false);
    expect(regex.text).toContain("[redacted]");
    for (const secret of SECRETS) expect(regex.text).not.toContain(secret);
  });

  it("get_context redacts URL credentials and sensitive context keys", async () => {
    const { client } = await connect(leakingHandler());
    const endpoint = await callTool(client, "get_context", { scope: "global", key: "endpoint" });
    expect(endpoint.isError).toBe(false);
    expect(endpoint.json.value).toBe("https://[redacted]@ctx.example.com/x?token=[redacted]");
    const apiKey = await callTool(client, "get_context", { scope: "node", id: "n_eval", key: "apiKey" });
    expect(apiKey.isError).toBe(false);
    expect(apiKey.json.value).toBe("[redacted]");
  });
});
