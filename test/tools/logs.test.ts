import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import { createMcpServer, STDIO_IDENTITY } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAllTools } from "../../src/tools/index.js";
import { startMockNodeRed, type MockHandler, type MockNodeRed } from "../mock-nodered.js";

const LOKI_ENV_KEYS = ["LOKI_URL", "LOKI_TOKEN", "LOKI_NAMESPACE", "LOKI_APP"] as const;

const streamsFixture = {
  status: "success",
  data: {
    resultType: "streams",
    result: [
      {
        stream: { namespace: "smart-home", app: "node-red", pod: "node-red-0" },
        values: [
          ["1700000002000000000", "tank cold"],
          ["1700000001000000000", "pump ok"],
        ],
      },
    ],
  },
};

let mock: MockNodeRed | undefined;
let tmp: string;
let cleanup: Array<() => Promise<void>> = [];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "logs-test-"));
  savedEnv = {};
  for (const key of LOKI_ENV_KEYS) savedEnv[key] = process.env[key];
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  await mock?.close();
  mock = undefined;
  for (const key of LOKI_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(tmp, { recursive: true, force: true });
});

interface Connected {
  client: Client;
  registry: ToolRegistry;
}

async function connect(handler: MockHandler): Promise<Connected> {
  mock = await startMockNodeRed(handler);
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar, context) => registerAllTools(registrar, context),
  });
  const client = new Client({ name: "logs-test-client", version: "0.0.0" });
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

function queryOf(path: string): URL {
  return new URL(path, "http://mock");
}

describe("get_logs registration and schema", () => {
  it("registers get_logs at read tier with optional since/grep string inputs", async () => {
    const { client, registry } = await connect(() => ({ body: streamsFixture }));

    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "get_logs");
    expect(tool).toBeDefined();
    expect(registry.tierOf("get_logs")).toBe("read");

    const schema = tool?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["grep", "since"]);
    expect(schema.properties.since).toMatchObject({ type: "string" });
    expect(schema.properties.grep).toMatchObject({ type: "string" });
    expect(schema.required).toBeUndefined();

    process.env.LOKI_URL = mock?.baseUrl ?? "";
    const result = await callTool(client, "get_logs");
    expect(result.isError).toBe(false);
  });
});

describe("get_logs query parameters", () => {
  it("queries Loki with default selector, 15m window, limit and bearer token", async () => {
    const { client } = await connect(() => ({ body: streamsFixture }));
    process.env.LOKI_URL = `${mock?.baseUrl ?? ""}/`;
    process.env.LOKI_TOKEN = "loki-secret-token";

    const result = await callTool(client, "get_logs");
    expect(result.isError).toBe(false);
    expect(result.json.count).toBe(2);
    const lines = result.json.lines as Array<Record<string, unknown>>;
    expect(lines.map((entry) => entry.line)).toEqual(["pump ok", "tank cold"]);
    expect(lines[0].timestamp).toBe(new Date(1_700_000_001_000).toISOString());
    expect(lines[1].timestamp).toBe(new Date(1_700_000_002_000).toISOString());
    expect(lines[0].labels).toMatchObject({ pod: "node-red-0" });

    const first = mock?.requests[0];
    expect(first?.method).toBe("GET");
    const url = queryOf(first?.path ?? "");
    expect(url.pathname).toBe("/loki/api/v1/query_range");
    expect(url.searchParams.get("query")).toBe('{namespace="smart-home", app="node-red"}');
    expect(url.searchParams.get("limit")).toBe("200");
    expect(url.searchParams.get("direction")).toBe("backward");
    const start = url.searchParams.get("start") ?? "";
    const end = url.searchParams.get("end") ?? "";
    expect(start).toMatch(/^\d+$/);
    expect(end).toMatch(/^\d+$/);
    expect(BigInt(end) - BigInt(start)).toBe(900_000n * 1_000_000n);
    expect(first?.headers.authorization).toBe("Bearer loki-secret-token");

    delete process.env.LOKI_TOKEN;
    const second = await callTool(client, "get_logs");
    expect(second.isError).toBe(false);
    expect(mock?.requests[1]?.headers.authorization).toBeUndefined();
  });
});

describe("get_logs since inputs", () => {
  it("accepts ISO timestamps, durations and epoch seconds/milliseconds and rejects invalid or future values", async () => {
    const { client } = await connect(() => ({ body: streamsFixture }));
    process.env.LOKI_URL = mock?.baseUrl ?? "";
    process.env.LOKI_TOKEN = "loki-secret-token";

    const iso = "2024-01-02T03:04:05.000Z";
    let result = await callTool(client, "get_logs", { since: iso });
    expect(result.isError).toBe(false);
    let url = queryOf(mock?.requests[0]?.path ?? "");
    expect(url.searchParams.get("start")).toBe(`${BigInt(Date.parse(iso)) * 1_000_000n}`);

    result = await callTool(client, "get_logs", { since: "1h" });
    expect(result.isError).toBe(false);
    url = queryOf(mock?.requests[1]?.path ?? "");
    expect(BigInt(url.searchParams.get("end") ?? "0") - BigInt(url.searchParams.get("start") ?? "0")).toBe(
      3600n * 1000n * 1_000_000n,
    );

    result = await callTool(client, "get_logs", { since: "1700000000" });
    expect(result.isError).toBe(false);
    url = queryOf(mock?.requests[2]?.path ?? "");
    expect(url.searchParams.get("start")).toBe("1700000000000000000");

    result = await callTool(client, "get_logs", { since: "1700000000000" });
    expect(result.isError).toBe(false);
    url = queryOf(mock?.requests[3]?.path ?? "");
    expect(url.searchParams.get("start")).toBe("1700000000000000000");

    result = await callTool(client, "get_logs", { since: "banana" });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");

    result = await callTool(client, "get_logs", {
      since: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });
});

describe("get_logs grep", () => {
  it("filters lines case-insensitively and echoes grep only when provided", async () => {
    const fixture = {
      status: "success",
      data: {
        resultType: "streams",
        result: [
          {
            stream: { namespace: "smart-home", app: "node-red" },
            values: [
              ["1700000003000000000", "PUMP stopped"],
              ["1700000002000000000", "ERROR: tank cold"],
              ["1700000001000000000", "Pump started"],
            ],
          },
        ],
      },
    };
    const { client } = await connect(() => ({ body: fixture }));
    process.env.LOKI_URL = mock?.baseUrl ?? "";

    const filtered = await callTool(client, "get_logs", { grep: "PUMP" });
    expect(filtered.isError).toBe(false);
    expect(filtered.json.count).toBe(2);
    expect(filtered.json.grep).toBe("PUMP");
    const lines = filtered.json.lines as Array<Record<string, unknown>>;
    expect(lines.map((entry) => entry.line)).toEqual(["Pump started", "PUMP stopped"]);

    const none = await callTool(client, "get_logs", { grep: "nomatch" });
    expect(none.isError).toBe(false);
    expect(none.json.count).toBe(0);
    expect(none.json.lines).toEqual([]);
    expect(none.json.grep).toBe("nomatch");

    const unfiltered = await callTool(client, "get_logs");
    expect(unfiltered.isError).toBe(false);
    expect(Object.hasOwn(unfiltered.json, "grep")).toBe(false);
  });
});

describe("get_logs ordering and empty results", () => {
  it("sorts lines across streams ascending by nanosecond timestamp", async () => {
    const fixture = {
      status: "success",
      data: {
        resultType: "streams",
        result: [
          {
            stream: { pod: "node-red-1" },
            values: [
              ["1700000005000000000", "e"],
              ["1700000001000000000", "a"],
            ],
          },
          {
            stream: { pod: "node-red-0" },
            values: [
              ["1700000004000000000", "d"],
              ["1700000002000000000", "b"],
              ["1700000003000000000", "c"],
            ],
          },
        ],
      },
    };
    const { client } = await connect(() => ({ body: fixture }));
    process.env.LOKI_URL = mock?.baseUrl ?? "";

    const result = await callTool(client, "get_logs");
    expect(result.isError).toBe(false);
    const lines = result.json.lines as Array<Record<string, unknown>>;
    expect(lines.map((entry) => entry.line)).toEqual(["a", "b", "c", "d", "e"]);
    expect(result.json.count).toBe(5);
  });

  it("returns an empty list for an empty streams result", async () => {
    const { client } = await connect(() => ({
      body: { status: "success", data: { resultType: "streams", result: [] } },
    }));
    process.env.LOKI_URL = mock?.baseUrl ?? "";

    const result = await callTool(client, "get_logs");
    expect(result.isError).toBe(false);
    expect(result.json.count).toBe(0);
    expect(result.json.lines).toEqual([]);
  });
});

describe("get_logs configuration and errors", () => {
  it("keeps get_logs listed and fails clearly when LOKI_URL is unset", async () => {
    delete process.env.LOKI_URL;
    const { client } = await connect(() => ({ body: streamsFixture }));

    const listed = await client.listTools();
    expect(listed.tools.some((tool) => tool.name === "get_logs")).toBe(true);

    const result = await callTool(client, "get_logs");
    expect(result.isError).toBe(true);
    expect(String(result.json.message)).toContain("Loki not configured");
    expect(String(result.json.message)).toContain("LOKI_URL");
    expect(mock?.requests).toHaveLength(0);
  });

  it("surfaces upstream HTTP errors, redacts tokens and rejects malformed responses", async () => {
    let reply: { status?: number; body?: unknown } = { status: 500, body: { message: "boom" } };
    const { client } = await connect(() => reply);
    process.env.LOKI_URL = mock?.baseUrl ?? "";
    process.env.LOKI_TOKEN = "loki-secret-token";

    let result = await callTool(client, "get_logs");
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({
      upstream: true,
      status: 500,
      method: "GET",
      path: "/loki/api/v1/query_range",
    });
    expect(result.text).toContain("500");
    expect(result.text).toContain("boom");

    reply = { status: 401, body: "token loki-secret-token rejected" };
    result = await callTool(client, "get_logs");
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("loki-secret-token");
    expect(result.text).toContain("[redacted]");
    expect(JSON.stringify(result.json)).not.toContain("loki-secret-token");

    reply = { status: 200, body: "not json" };
    result = await callTool(client, "get_logs");
    expect(result.isError).toBe(true);
    expect(result.json.upstream).toBe(true);

    reply = { status: 200, body: { status: "error", error: "parse error at line 1" } };
    result = await callTool(client, "get_logs");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("parse error");

    reply = { status: 200, body: { status: "success", data: { resultType: "matrix", result: [] } } };
    result = await callTool(client, "get_logs");
    expect(result.isError).toBe(true);
  });
});

describe("get_logs selector escaping", () => {
  it("escapes quotes and backslashes in namespace and app labels", async () => {
    const { client } = await connect(() => ({ body: streamsFixture }));
    process.env.LOKI_URL = mock?.baseUrl ?? "";
    delete process.env.LOKI_TOKEN;
    const ns = 'smart"home\\evil';
    const app = "node-red\nfoo";
    process.env.LOKI_NAMESPACE = ns;
    process.env.LOKI_APP = app;

    const result = await callTool(client, "get_logs");
    expect(result.isError).toBe(false);
    const url = queryOf(mock?.requests[0]?.path ?? "");
    const expected = `{namespace=${JSON.stringify(ns)}, app=${JSON.stringify(app)}}`;
    expect(url.searchParams.get("query")).toBe(expected);
    expect(expected).toContain('\\"');
    expect(expected).toContain("\\\\");

    process.env.LOKI_NAMESPACE = "";
    const fallback = await callTool(client, "get_logs");
    expect(fallback.isError).toBe(false);
    const fallbackUrl = queryOf(mock?.requests[1]?.path ?? "");
    expect(fallbackUrl.searchParams.get("query")).toBe(
      `{namespace="smart-home", app=${JSON.stringify(app)}}`,
    );
  });
});
