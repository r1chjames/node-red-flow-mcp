import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { UpstreamError } from "../../src/nodered/client.js";
import type { ProbeEvent, ProbeEventsQuery, ProbeEventsResponse } from "../../src/nodered/types.js";
import { createMcpServer, STDIO_IDENTITY, type ServerContext } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAllTools } from "../../src/tools/index.js";
import { registerTraceTools, type TraceClient, type TraceToolsOptions } from "../../src/tools/trace.js";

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

function response(events: ProbeEvent[]): ProbeEventsResponse {
  return { events, count: events.length, capacity: 500 };
}

function probeEvent(
  type: string,
  msgid: string,
  overrides: Partial<Omit<ProbeEvent, "type" | "msgid">> = {},
): ProbeEvent {
  return {
    type,
    msgid,
    from: null,
    to: null,
    port: null,
    ts: 1_000,
    summary: "keys=2 payload=string",
    ...overrides,
  };
}

class FakeTraceClient implements TraceClient {
  readonly queries: ProbeEventsQuery[] = [];
  private index = 0;
  constructor(private readonly snapshots: Array<ProbeEventsResponse | Error>) {}
  async getProbeEvents(query: ProbeEventsQuery = {}): Promise<ProbeEventsResponse> {
    this.queries.push(query);
    const snapshot = this.snapshots[Math.min(this.index, this.snapshots.length - 1)];
    this.index += 1;
    if (snapshot instanceof Error) throw snapshot;
    if (!snapshot) throw new Error("no snapshot configured");
    return snapshot;
  }
}

let tmp: string;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "trace-test-"));
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  rmSync(tmp, { recursive: true, force: true });
});

async function connectTrace(options: TraceToolsOptions): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar, context) => registerTraceTools(registrar, context, options),
  });
  const client = new Client({ name: "trace-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

describe("trace_message registration", () => {
  it("registers trace_message at read tier with msg_id/node_id/seconds schema and is wired through registerAllTools", async () => {
    const fake = new FakeTraceClient([response([])]);
    const { client, registry } = await connectTrace({
      client: fake,
      wait: async () => {},
      pollIntervalMs: 1_000,
    });

    expect(registry.tierOf("trace_message")).toBe("read");

    const listed = await client.listTools();
    const trace = listed.tools.find((tool) => tool.name === "trace_message");
    const schema = trace?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["msg_id", "node_id", "seconds"]);
    expect(schema.properties.msg_id).toMatchObject({ type: "string" });
    expect(schema.properties.node_id).toMatchObject({ type: "string" });
    expect(schema.properties.seconds).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 60,
      default: 10,
    });

    const allRegistry = new ToolRegistry();
    const context: ServerContext = {
      identity: STDIO_IDENTITY,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registry: allRegistry,
    };
    registerAllTools(
      {
        registerTool: (definition) => {
          allRegistry.register(definition.name, definition.tier);
        },
      },
      context,
    );
    expect(allRegistry.tierOf("trace_message")).toBe("read");
  });
});

describe("trace_message validation", () => {
  it("requires msg_id or node_id and rejects empty or out-of-range arguments without calling the client", async () => {
    const fake = new FakeTraceClient([response([])]);
    const { client } = await connectTrace({
      client: fake,
      wait: async () => {},
      pollIntervalMs: 1_000,
    });

    for (const args of [
      {},
      { msg_id: "", seconds: 1 },
      { node_id: "", seconds: 1 },
      { msg_id: "m1", seconds: 61 },
      { msg_id: "m1", seconds: 0 },
      { msg_id: "m1", seconds: 1.5 },
    ]) {
      const result = await callTool(client, "trace_message", args);
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }
    const both = await callTool(client, "trace_message", { msg_id: "m1", node_id: "n1", seconds: 1 });
    expect(both.isError).toBe(true);
    expect(both.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(both.json.message).toBe("trace_message accepts msg_id or node_id, not both");
    expect(fake.queries).toEqual([]);
  });
});

describe("trace_message polling and correlation", () => {
  it("polls multiple snapshots by msg_id, dedupes events, keeps only send hops sorted by ts and renders table and mermaid", async () => {
    const M = "aaaaaaaaaaaa";
    const fake = new FakeTraceClient([
      response([
        probeEvent("send", M, {
          from: "node_a",
          to: "node_b",
          port: 0,
          ts: 300,
          summary: "keys=2 payload=string clone=false",
        }),
        probeEvent("deliver", M, {
          from: "node_a",
          to: "node_b",
          port: 0,
          ts: 310,
          summary: "keys=2 payload=string",
        }),
        probeEvent("send", M, {
          from: "node_b",
          to: "node_c",
          port: 2,
          ts: 600,
          summary: "keys=3 payload=number",
        }),
      ]),
      response([
        probeEvent("send", M, {
          from: "node_a",
          to: "node_b",
          port: 0,
          ts: 300,
          summary: "keys=2 payload=string clone=false",
        }),
        probeEvent("complete", M, {
          from: "node_b",
          ts: 650,
          summary: "keys=3 payload=number error=false",
        }),
        probeEvent("send", M, {
          from: "node_c",
          to: "node_d",
          port: 1,
          ts: 500,
          summary: "keys=2\npayload=string",
        }),
      ]),
      response([
        probeEvent("send", M, {
          from: "node_c",
          to: "node_d",
          port: 1,
          ts: 500,
          summary: "keys=2\npayload=string",
        }),
      ]),
    ]);
    const waitCalls: number[] = [];
    const { client } = await connectTrace({
      client: fake,
      pollIntervalMs: 400,
      wait: async (ms) => {
        waitCalls.push(ms);
      },
    });

    const result = await callTool(client, "trace_message", { msg_id: "m1", seconds: 1 });
    expect(result.isError).toBe(false);
    expect(fake.queries).toEqual([
      { msg_id: "m1", limit: 500 },
      { msg_id: "m1", limit: 500 },
      { msg_id: "m1", limit: 500 },
      { msg_id: "m1", limit: 500 },
    ]);
    expect(waitCalls).toEqual([400, 400, 200]);
    expect(result.json.query).toEqual({ msg_id: "m1", seconds: 1 });
    expect(result.json.correlated_msg_id).toBe(M);
    expect(result.json.hops).toEqual([
      {
        from_node: "node_a",
        to_node: "node_b",
        port: 0,
        ts: 300,
        summary: "keys=2 payload=string clone=false",
      },
      { from_node: "node_c", to_node: "node_d", port: 1, ts: 500, summary: "keys=2\npayload=string" },
      { from_node: "node_b", to_node: "node_c", port: 2, ts: 600, summary: "keys=3 payload=number" },
    ]);
    expect(result.json.nodes).toEqual(["node_a", "node_b", "node_c", "node_d"]);

    const table = (result.json.table as string).split("\n");
    expect(table[0]).toBe("from_node\tto_node\tport\tts\tsummary");
    expect(table).toHaveLength(4);
    expect(table[1]).toBe("node_a\tnode_b\t0\t300\tkeys=2 payload=string clone=false");
    expect(table[2]).toBe("node_c\tnode_d\t1\t500\tkeys=2 payload=string");
    expect(table[3]).toBe("node_b\tnode_c\t2\t600\tkeys=3 payload=number");

    const mermaid = result.json.mermaid as string;
    expect(mermaid.split("\n")[0]).toBe("sequenceDiagram");
    expect(mermaid).toContain("participant n0 as node_a");
    expect(mermaid).toContain("participant n1 as node_b");
    expect(mermaid).toContain("participant n2 as node_c");
    expect(mermaid).toContain("participant n3 as node_d");
    expect(mermaid).toContain("n0->>n1: port 0");
    expect(mermaid).toContain("n2->>n3: port 1");
    expect(mermaid).toContain("n1->>n2: port 2");
  });

  it("accepts a 12-hex probe alias for msg_id and returns empty when the alias is absent", async () => {
    const M = "bbbbbbbbbbbb";
    const OTHER = "cccccccccccc";
    const foundFake = new FakeTraceClient([
      response([
        probeEvent("send", M, {
          from: "node_a",
          to: "node_b",
          port: 0,
          ts: 100,
          summary: "alias hop",
        }),
        probeEvent("send", OTHER, {
          from: "node_x",
          to: "node_y",
          port: 0,
          ts: 200,
          summary: "other alias",
        }),
      ]),
    ]);
    const { client } = await connectTrace({
      client: foundFake,
      pollIntervalMs: 1_000,
      wait: async () => {},
    });

    const found = await callTool(client, "trace_message", { msg_id: M, seconds: 1 });
    expect(found.isError).toBe(false);
    expect(foundFake.queries).toEqual([{ limit: 500 }, { limit: 500 }]);
    expect(found.json.correlated_msg_id).toBe(M);
    expect(found.json.hops).toEqual([
      { from_node: "node_a", to_node: "node_b", port: 0, ts: 100, summary: "alias hop" },
    ]);
    expect(found.json.nodes).toEqual(["node_a", "node_b"]);

    const missingFake = new FakeTraceClient([
      response([
        probeEvent("send", M, {
          from: "node_a",
          to: "node_b",
          port: 0,
          ts: 100,
          summary: "alias hop",
        }),
      ]),
    ]);
    const { client: missingClient } = await connectTrace({
      client: missingFake,
      pollIntervalMs: 1_000,
      wait: async () => {},
    });
    const missing = await callTool(missingClient, "trace_message", {
      msg_id: "dddddddddddd",
      seconds: 1,
    });
    expect(missing.isError).toBe(false);
    expect(missingFake.queries).toEqual([{ limit: 500 }, { limit: 500 }]);
    expect(missing.json).toMatchObject({
      correlated_msg_id: null,
      hops: [],
      nodes: [],
      table: "(no hops observed)",
      mermaid: "sequenceDiagram",
    });
  });

  it("preserves duplicate identical sends within a snapshot while deduping repeated snapshots", async () => {
    const M = "eeeeeeeeeeee";
    const dup = probeEvent("send", M, {
      from: "node_a",
      to: "node_b",
      port: 0,
      ts: 500,
      summary: "duplicate send",
    });
    const fake = new FakeTraceClient([response([dup, dup])]);
    const { client } = await connectTrace({
      client: fake,
      pollIntervalMs: 1_000,
      wait: async () => {},
    });

    const result = await callTool(client, "trace_message", { msg_id: "mdup", seconds: 1 });
    expect(result.isError).toBe(false);
    expect(fake.queries).toEqual([
      { msg_id: "mdup", limit: 500 },
      { msg_id: "mdup", limit: 500 },
    ]);
    expect(result.json.hops).toEqual([
      { from_node: "node_a", to_node: "node_b", port: 0, ts: 500, summary: "duplicate send" },
      { from_node: "node_a", to_node: "node_b", port: 0, ts: 500, summary: "duplicate send" },
    ]);
    expect(result.json.nodes).toEqual(["node_a", "node_b"]);
  });

  it("correlates a new alias appearing after start for node_id, includes its earlier hops and excludes unrelated traffic", async () => {
    const OLD = "aaaaaaaaaaaa";
    const NEW = "bbbbbbbbbbbb";
    const UNREL = "cccccccccccc";
    const fake = new FakeTraceClient([
      response([
        probeEvent("send", OLD, { from: "n_in", to: "n_fn", port: 0, ts: 100, summary: "old hop" }),
        probeEvent("deliver", OLD, {
          from: "n_in",
          to: "n_fn",
          port: 0,
          ts: 110,
          summary: "old deliver",
        }),
      ]),
      response([
        probeEvent("send", NEW, { from: "n_in", to: "n_fn", port: 0, ts: 300, summary: "step 1" }),
        probeEvent("send", NEW, { from: "n_fn", to: "n_out", port: 0, ts: 310, summary: "step 2" }),
        probeEvent("send", UNREL, {
          from: "n_other",
          to: "n_else",
          port: 0,
          ts: 320,
          summary: "unrelated",
        }),
      ]),
      response([
        probeEvent("send", NEW, { from: "n_out", to: "n_end", port: 0, ts: 400, summary: "step 3" }),
        probeEvent("send", UNREL, {
          from: "n_other",
          to: "n_else",
          port: 0,
          ts: 410,
          summary: "unrelated later",
        }),
      ]),
    ]);
    const { client } = await connectTrace({
      client: fake,
      pollIntervalMs: 400,
      wait: async () => {},
    });

    const result = await callTool(client, "trace_message", { node_id: "n_in", seconds: 1 });
    expect(result.isError).toBe(false);
    expect(fake.queries).toEqual([{ limit: 500 }, { limit: 500 }, { limit: 500 }, { limit: 500 }]);
    expect(result.json.query).toEqual({ node_id: "n_in", seconds: 1 });
    expect(result.json.correlated_msg_id).toBe(NEW);
    expect(result.json.hops).toEqual([
      { from_node: "n_in", to_node: "n_fn", port: 0, ts: 300, summary: "step 1" },
      { from_node: "n_fn", to_node: "n_out", port: 0, ts: 310, summary: "step 2" },
      { from_node: "n_out", to_node: "n_end", port: 0, ts: 400, summary: "step 3" },
    ]);
    expect(result.json.nodes).toEqual(["n_in", "n_fn", "n_out", "n_end"]);
    expect(result.json.table as string).not.toContain("unrelated");
    expect(result.json.mermaid as string).not.toContain("n_else");
  });

  it("falls back to the newest baseline alias for node_id when no new alias appears", async () => {
    const OLD = "aaaaaaaaaaaa";
    const BASE = "bbbbbbbbbbbb";
    const OTHER = "cccccccccccc";
    const fake = new FakeTraceClient([
      response([
        probeEvent("send", OLD, { from: "n_in", to: "n_a", port: 0, ts: 100, summary: "old" }),
        probeEvent("send", BASE, {
          from: "n_in",
          to: "n_b",
          port: 0,
          ts: 200,
          summary: "base newest",
        }),
      ]),
      response([
        probeEvent("send", OTHER, {
          from: "n_other",
          to: "n_else",
          port: 0,
          ts: 300,
          summary: "later unrelated",
        }),
        probeEvent("send", OLD, {
          from: "n_other",
          to: "n_else",
          port: 0,
          ts: 900,
          summary: "later old branch",
        }),
      ]),
    ]);
    const { client } = await connectTrace({
      client: fake,
      pollIntervalMs: 500,
      wait: async () => {},
    });

    const result = await callTool(client, "trace_message", { node_id: "n_in", seconds: 1 });
    expect(result.isError).toBe(false);
    expect(fake.queries).toHaveLength(3);
    expect(result.json.correlated_msg_id).toBe(BASE);
    expect(result.json.hops).toEqual([
      { from_node: "n_in", to_node: "n_b", port: 0, ts: 200, summary: "base newest" },
    ]);
    expect(result.json.nodes).toEqual(["n_in", "n_b"]);
  });

  it("returns empty hops and null correlated_msg_id when no events are observed", async () => {
    for (const args of [
      { msg_id: "missing", seconds: 1 },
      { node_id: "n_none", seconds: 1 },
    ]) {
      const fake = new FakeTraceClient([response([])]);
      const { client } = await connectTrace({
        client: fake,
        pollIntervalMs: 1_000,
        wait: async () => {},
      });
      const result = await callTool(client, "trace_message", args);
      expect(result.isError).toBe(false);
      expect(result.json).toMatchObject({
        query: args,
        correlated_msg_id: null,
        hops: [],
        nodes: [],
        table: "(no hops observed)",
        mermaid: "sequenceDiagram",
      });
    }
  });

  it("sanitizes mermaid participant ids", async () => {
    const M = "dddddddddddd";
    const fake = new FakeTraceClient([
      response([
        probeEvent("send", M, {
          from: "node a;b\nc",
          to: "node d",
          port: 0,
          ts: 100,
          summary: "s",
        }),
      ]),
    ]);
    const { client } = await connectTrace({
      client: fake,
      pollIntervalMs: 1_000,
      wait: async () => {},
    });

    const result = await callTool(client, "trace_message", { msg_id: "m1", seconds: 1 });
    expect(result.isError).toBe(false);
    expect(result.json.mermaid).toBe(
      "sequenceDiagram\nparticipant n0 as node_a_b_c\nparticipant n1 as node_d\nn0->>n1: port 0",
    );
  });
});

describe("trace_message error surfacing", () => {
  it("surfaces upstream probe errors as isError results with upstream fields", async () => {
    const error = new UpstreamError("Node-RED GET /mcp-probe/events returned 404: not found", {
      status: 404,
      method: "GET",
      path: "/mcp-probe/events",
    });
    const fake = new FakeTraceClient([error]);
    const { client } = await connectTrace({
      client: fake,
      pollIntervalMs: 1_000,
      wait: async () => {},
    });

    const result = await callTool(client, "trace_message", { msg_id: "m1", seconds: 1 });
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({
      upstream: true,
      status: 404,
      method: "GET",
      path: "/mcp-probe/events",
    });
    expect(result.text).toContain("/mcp-probe/events");
  });
});
