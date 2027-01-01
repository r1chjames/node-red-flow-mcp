import { mkdtempSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import { CommsRingBuffer, type CommsCategory } from "../../src/comms/buffer.js";
import { CommsAuthError, type CommsState } from "../../src/comms/client.js";
import {
  createMcpServer,
  STDIO_IDENTITY,
  watchStdinShutdown,
  type ServerContext,
  type ToolRegistrar,
} from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import {
  registerCommsTools,
  setSharedCommsClient,
  stopSharedCommsClient,
  type CommsClientLike,
  type CommsToolsOptions,
} from "../../src/tools/comms.js";
import { registerAllTools } from "../../src/tools/index.js";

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

interface FakeClient extends CommsClientLike {
  buffer: CommsRingBuffer;
  state: CommsState;
  lastError?: Error;
  authError?: CommsAuthError;
  startCalls: number;
  stopCalls: number;
}

function makeClient(overrides: Partial<FakeClient> = {}): {
  client: FakeClient;
  push: (category: CommsCategory, topic: string, data: Record<string, unknown>, timestamp: number) => void;
} {
  const buffer =
    overrides.buffer ?? new CommsRingBuffer({ maxEntriesPerCategory: 200, maxTotalBytes: 100_000 });
  const client: FakeClient = {
    buffer,
    state: "connected",
    startCalls: 0,
    stopCalls: 0,
    start() {
      this.startCalls++;
    },
    stop() {
      this.stopCalls++;
    },
    waitForConnected: async () => client.state === "connected",
    ...overrides,
  };
  const push = (
    category: CommsCategory,
    topic: string,
    data: Record<string, unknown>,
    timestamp: number,
  ): void => {
    buffer.push(category, topic, data, timestamp);
  };
  return { client, push };
}

let tmp: string;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "comms-test-"));
  cleanup = [];
});

afterEach(async () => {
  setSharedCommsClient(undefined);
  for (const fn of cleanup) await fn();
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

async function connectServer(
  registerTools: (registrar: ToolRegistrar, context: ServerContext) => void,
): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools,
  });
  const client = new Client({ name: "comms-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

async function connectComms(
  client: CommsClientLike,
  options: Omit<CommsToolsOptions, "client"> = {},
): Promise<Client> {
  const connected = await connectServer((registrar, context) =>
    registerCommsTools(registrar, context, { client, ...options }),
  );
  return connected.client;
}

describe("comms tool registration", () => {
  it("registers get_debug and get_status at read tier with expected schemas", async () => {
    const { client: fake } = makeClient();
    setSharedCommsClient(fake);
    const { client, registry } = await connectServer((registrar, context) =>
      registerAllTools(registrar, context),
    );

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...INSPECT_TOOL_NAMES, "get_debug", "get_status"]));
    expect(registry.tierOf("get_debug")).toBe("read");
    expect(registry.tierOf("get_status")).toBe("read");

    const getDebug = listed.tools.find((tool) => tool.name === "get_debug");
    const debugSchema = getDebug?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(debugSchema.type).toBe("object");
    expect(Object.keys(debugSchema.properties).sort()).toEqual(["flow", "level", "node", "since"]);
    expect(debugSchema.required).toBeUndefined();
    expect(Array.isArray(debugSchema.properties.level?.anyOf)).toBe(true);
    expect(JSON.stringify(debugSchema.properties.level)).toContain("warning");
    expect(JSON.stringify(debugSchema.properties.level)).toContain("debug");

    const getStatus = listed.tools.find((tool) => tool.name === "get_status");
    const statusSchema = getStatus?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(statusSchema.type).toBe("object");
    expect(Object.keys(statusSchema.properties)).toEqual(["flow"]);
    expect(statusSchema.required).toBeUndefined();

    const debug = await callTool(client, "get_debug");
    expect(debug.isError).toBe(false);
    expect(debug.json).toMatchObject({ connected: true, count: 0, dropped: 0, events: [] });

    const status = await callTool(client, "get_status");
    expect(status.isError).toBe(false);
    expect(status.json).toMatchObject({ connected: true, count: 0, statuses: [] });
  });
});

describe("get_debug filtering", () => {
  function seedDebug(): ReturnType<typeof makeClient> {
    const fake = makeClient();
    fake.push(
      "debug",
      "debug/n1",
      { id: "n1", name: "Tank sensor", z: "tab_1", msg: "hot", level: 20 },
      1_000,
    );
    fake.push("debug", "debug/n2", { id: "n2", name: "Pump", z: "tab_2", msg: "cold", level: 30 }, 2_000);
    fake.push("debug", "debug/n1", { id: "n1", name: "Tank sensor", z: "tab_1", msg: "ok" }, 3_000);
    fake.push(
      "debug",
      "debug/n3",
      {
        id: "n3",
        name: "Payload",
        z: "tab_1",
        msg: '{"level":20,"text":"not a log level"}',
        format: "Object",
      },
      4_000,
    );
    return fake;
  }

  it("returns all events with normalized fields and Node-RED log levels", async () => {
    const { client: fake } = seedDebug();
    const client = await connectComms(fake);

    const all = await callTool(client, "get_debug");
    expect(all.isError).toBe(false);
    expect(all.json.count).toBe(4);
    const events = all.json.events as Array<Record<string, unknown>>;
    expect(events[0]).toMatchObject({
      timestamp: new Date(1_000).toISOString(),
      topic: "debug/n1",
      id: "n1",
      name: "Tank sensor",
      flow: "tab_1",
      level: "error",
      level_value: 20,
      msg: "hot",
    });
    expect(events.map((event) => event.level)).toEqual(["error", "warn", "info", "info"]);
  });

  it("filters by node id, node name, flow, and level", async () => {
    const { client: fake } = seedDebug();
    const client = await connectComms(fake);
    const ids = async (args: Record<string, unknown>): Promise<unknown[]> => {
      const result = await callTool(client, "get_debug", args);
      expect(result.isError).toBe(false);
      return (result.json.events as Array<Record<string, unknown>>).map((event) => event.id);
    };

    expect(await ids({ node: "n1" })).toEqual(["n1", "n1"]);
    expect(await ids({ node: "Pump" })).toEqual(["n2"]);
    expect(await ids({ flow: "tab_1" })).toEqual(["n1", "n1", "n3"]);
    expect(await ids({ level: "error" })).toEqual(["n1"]);
    expect(await ids({ level: 2 })).toEqual(["n2"]);
    expect(await ids({ level: "warn" })).toEqual(["n2"]);
    expect(await ids({ level: "warning" })).toEqual(["n2"]);
    expect(await ids({ level: "info" })).toEqual(["n1", "n3"]);
    expect(await ids({ level: "debug" })).toEqual(["n1", "n3"]);
    expect(await ids({ flow: "tab_1", level: "info" })).toEqual(["n1", "n3"]);
  });

  it("filters by absolute ISO timestamp and relative duration", async () => {
    const { client: fake } = seedDebug();
    const client = await connectComms(fake);

    const since = await callTool(client, "get_debug", { since: new Date(1_500).toISOString() });
    expect(since.isError).toBe(false);
    expect((since.json.events as Array<Record<string, unknown>>).map((event) => event.id)).toEqual([
      "n2",
      "n1",
      "n3",
    ]);

    const now = Date.now();
    const fresh = makeClient();
    fresh.push("debug", "debug/recent", { id: "recent", msg: "now", level: 3 }, now - 1_000);
    fresh.push("debug", "debug/old", { id: "old", msg: "before", level: 3 }, now - 2 * 3_600_000);
    const freshClient = await connectComms(fresh.client);
    const relative = await callTool(freshClient, "get_debug", { since: "1h" });
    expect(relative.isError).toBe(false);
    expect((relative.json.events as Array<Record<string, unknown>>).map((event) => event.id)).toEqual([
      "recent",
    ]);
  });

  it("rejects invalid since with ERR_SCHEMA_VALIDATION", async () => {
    const { client: fake } = seedDebug();
    const client = await connectComms(fake);
    const result = await callTool(client, "get_debug", { since: "banana" });
    expect(result.isError).toBe(true);
    expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("redacts URL credentials, query tokens and sensitive msg fields", async () => {
    const { client: fake, push } = makeClient();
    push(
      "debug",
      "debug/n1",
      { id: "n1", msg: "failed POST https://svc:pass@api.example.com/x?token=DBG-TOKEN" },
      1_000,
    );
    push(
      "debug",
      "debug/n2",
      { id: "n2", msg: { password: "DBG-PASSWORD", note: "keep", url: "https://u:pw@h/x" } },
      2_000,
    );
    const client = await connectComms(fake);
    const result = await callTool(client, "get_debug");
    expect(result.isError).toBe(false);
    const events = result.json.events as Array<Record<string, unknown>>;
    expect(events[0].msg).toBe("failed POST https://[redacted]@api.example.com/x?token=[redacted]");
    expect(events[1].msg).toEqual({ password: "[redacted]", note: "keep", url: "https://[redacted]@h/x" });
    for (const secret of ["svc:pass", "DBG-TOKEN", "DBG-PASSWORD", "u:pw"])
      expect(result.text).not.toContain(secret);
  });
});

describe("get_status", () => {
  it("returns the latest status per node sorted by id, with optional flow filter", async () => {
    const { client: fake, push } = makeClient();
    push("status", "status/n1", { text: "connecting", fill: "yellow", shape: "ring" }, 1_000);
    push("status", "status/n2", { text: "idle", fill: "grey", shape: "dot" }, 1_500);
    push("status", "status/n1", { text: "connected", fill: "green", shape: "dot" }, 2_000);
    push("status", "status/n3", { text: "gone" }, 2_100);
    push("status", "status/n3", {}, 2_200); // Node-RED clears a status with an empty one
    const flows = [
      { id: "n1", type: "inject", z: "tab_1" },
      { id: "n2", type: "inject", z: "tab_2" },
    ];
    const client = await connectComms(fake, { nodeRed: { getFlows: async () => ({ rev: "r1", flows }) } });

    const all = await callTool(client, "get_status");
    expect(all.isError).toBe(false);
    expect(all.json.count).toBe(2);
    const statuses = all.json.statuses as Array<Record<string, unknown>>;
    expect(statuses.map((entry) => entry.id)).toEqual(["n1", "n2"]);
    expect(statuses[0]).toMatchObject({
      id: "n1",
      status: { text: "connected", fill: "green", shape: "dot" },
      timestamp: new Date(2_000).toISOString(),
    });
    expect(statuses[1]).toMatchObject({
      id: "n2",
      status: { text: "idle", fill: "grey", shape: "dot" },
    });

    const tab1 = await callTool(client, "get_status", { flow: "tab_1" });
    expect(tab1.json.count).toBe(1);
    expect((tab1.json.statuses as Array<Record<string, unknown>>).map((entry) => entry.id)).toEqual(["n1"]);

    const missing = await callTool(client, "get_status", { flow: "tab_missing" });
    expect(missing.isError).toBe(false);
    expect(missing.json.count).toBe(0);
    expect(missing.json.statuses).toEqual([]);
  });

  it("returns an empty list for a connected client with an empty buffer", async () => {
    const { client: fake } = makeClient();
    const client = await connectComms(fake);
    const result = await callTool(client, "get_status");
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ connected: true, count: 0, statuses: [] });
  });

  it("keeps a quiet node's status when a busy node fills the buffer", async () => {
    const { client: fake, push } = makeClient({ buffer: new CommsRingBuffer({ maxEntriesPerCategory: 5 }) });
    push("status", "status/quiet", { text: "connected" }, 1);
    for (let i = 0; i < 20; i++) push("status", "status/busy", { text: String(i) }, 2 + i);
    const client = await connectComms(fake);
    const { json } = await callTool(client, "get_status");
    expect(json.statuses).toMatchObject([
      { id: "busy", status: { text: "19" } },
      { id: "quiet", status: { text: "connected" } },
    ]);
  });

  it("reports frames it could not read", async () => {
    const { client: fake } = makeClient({ malformedFrames: 3 });
    const client = await connectComms(fake);
    for (const tool of ["get_status", "get_debug"])
      expect((await callTool(client, tool)).json.malformed_frames).toBe(3);
  });

  it("redacts URL credentials inside status objects", async () => {
    const { client: fake, push } = makeClient();
    push("status", "status/n1", { text: "call https://u:stpass@h/x?key=ST-TOKEN", fill: "green" }, 1_000);
    const client = await connectComms(fake);
    const result = await callTool(client, "get_status");
    expect(result.isError).toBe(false);
    const statuses = result.json.statuses as Array<Record<string, unknown>>;
    expect(statuses[0].status).toEqual({ text: "call https://[redacted]@h/x?key=[redacted]", fill: "green" });
    for (const secret of ["u:stpass", "ST-TOKEN"]) expect(result.text).not.toContain(secret);
  });
});

describe("comms error handling", () => {
  it("returns an upstream error when the client stays disconnected", async () => {
    const { client: fake } = makeClient({
      state: "reconnecting",
      lastError: new Error("connection refused"),
    });
    const client = await connectComms(fake, { waitTimeoutMs: 5 });

    for (const tool of ["get_debug", "get_status"]) {
      const result = await callTool(client, tool);
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({ upstream: true, state: "reconnecting" });
      expect(String(result.json.message)).toContain("not connected");
      expect(String(result.json.message)).toContain("connection refused");
    }
  });

  it("returns an auth failure without starting the client", async () => {
    const { client: fake } = makeClient({
      state: "auth_failed",
      authError: new CommsAuthError("Invalid token"),
    });
    const client = await connectComms(fake, { waitTimeoutMs: 5 });

    const result = await callTool(client, "get_debug");
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({
      upstream: true,
      auth_failed: true,
      state: "auth_failed",
    });
    expect(String(result.json.message)).toContain("authentication failed");
    expect(String(result.json.message)).toContain("Invalid token");
    expect(fake.startCalls).toBe(0);
  });

  it("returns ERR_SCHEMA_VALIDATION for invalid level and empty since", async () => {
    const { client: fake } = makeClient();
    const client = await connectComms(fake);

    const badLevel = await callTool(client, "get_debug", { level: "fatal" });
    expect(badLevel.isError).toBe(true);
    expect(badLevel.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const emptySince = await callTool(client, "get_debug", { since: "" });
    expect(emptySince.isError).toBe(true);
    expect(emptySince.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("returns a structured error when NODERED_TOKEN is missing", async () => {
    const savedUrl = process.env.NODERED_URL;
    const savedToken = process.env.NODERED_TOKEN;
    try {
      setSharedCommsClient(undefined);
      process.env.NODERED_URL = "http://127.0.0.1:1880";
      delete process.env.NODERED_TOKEN;
      const { client } = await connectServer((registrar, context) => registerCommsTools(registrar, context));
      for (const tool of ["get_debug", "get_status"]) {
        const result = await callTool(client, tool);
        expect(result.isError).toBe(true);
        expect(result.json).toMatchObject({ upstream: true });
        expect(String(result.json.message)).toContain("NODERED_TOKEN");
      }
    } finally {
      setSharedCommsClient(undefined);
      if (savedUrl === undefined) delete process.env.NODERED_URL;
      else process.env.NODERED_URL = savedUrl;
      if (savedToken === undefined) delete process.env.NODERED_TOKEN;
      else process.env.NODERED_TOKEN = savedToken;
    }
  });

  it("returns a structured error when NODERED_URL is malformed", async () => {
    const savedUrl = process.env.NODERED_URL;
    const savedToken = process.env.NODERED_TOKEN;
    try {
      setSharedCommsClient(undefined);
      process.env.NODERED_URL = "not-a-url";
      process.env.NODERED_TOKEN = "tok";
      const { client } = await connectServer((registrar, context) => registerAllTools(registrar, context));
      const result = await callTool(client, "get_debug");
      expect(result.isError).toBe(true);
      expect(result.json).toMatchObject({ upstream: true });
      expect(String(result.json.message)).toMatch(/Invalid URL/i);
    } finally {
      setSharedCommsClient(undefined);
      if (savedUrl === undefined) delete process.env.NODERED_URL;
      else process.env.NODERED_URL = savedUrl;
      if (savedToken === undefined) delete process.env.NODERED_TOKEN;
      else process.env.NODERED_TOKEN = savedToken;
    }
  });

  it("stops the previous shared client when replaced or cleared", () => {
    const { client: first } = makeClient();
    const { client: second } = makeClient();

    setSharedCommsClient(first);
    setSharedCommsClient(second);
    expect(first.stopCalls).toBe(1);
    expect(second.stopCalls).toBe(0);

    setSharedCommsClient(undefined);
    expect(second.stopCalls).toBe(1);
  });

  it("stopSharedCommsClient stops and clears the shared client", () => {
    const { client: fake } = makeClient();
    setSharedCommsClient(fake);
    stopSharedCommsClient();
    expect(fake.stopCalls).toBe(1);
    stopSharedCommsClient();
    expect(fake.stopCalls).toBe(1);
  });

  it("stops the shared client once when stdio stdin ends or closes", () => {
    const { client: fake } = makeClient();
    setSharedCommsClient(fake);
    const stream = new EventEmitter();
    watchStdinShutdown(stream as unknown as Pick<NodeJS.ReadableStream, "on" | "off">);
    stream.emit("end");
    expect(fake.stopCalls).toBe(1);
    stream.emit("close");
    expect(fake.stopCalls).toBe(1);
    expect(stream.listenerCount("end")).toBe(0);
    expect(stream.listenerCount("close")).toBe(0);
  });
});
