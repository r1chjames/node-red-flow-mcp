import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import { CommsRingBuffer } from "../../src/comms/buffer.js";
import { CommsAuthError, type CommsState } from "../../src/comms/client.js";
import type { FlowsResponse, NodeRedNode } from "../../src/nodered/types.js";
import { ShutdownGate } from "../../src/shutdown.js";
import { createMcpServer, STDIO_IDENTITY, type ServerContext } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import type { CommsClientLike } from "../../src/tools/comms.js";
import { registerAllTools } from "../../src/tools/index.js";
import { registerWatchTools, type WatchClient, type WatchToolsOptions } from "../../src/tools/watch.js";

interface ToolResponse {
  isError: boolean;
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
    json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

class FakeComms implements CommsClientLike {
  readonly buffer: CommsRingBuffer;
  state: CommsState = "connected";
  lastError?: Error;
  authError?: CommsAuthError;
  startCalls = 0;
  stopCalls = 0;

  constructor(buffer = new CommsRingBuffer()) {
    this.buffer = buffer;
  }

  start(): void {
    this.startCalls++;
    if (this.state === "idle" || this.state === "stopped") this.state = "connected";
  }

  stop(): void {
    this.stopCalls++;
    this.state = "stopped";
  }

  async waitForConnected(): Promise<boolean> {
    return this.state === "connected";
  }
}

interface FakeWatchState {
  flows: NodeRedNode[];
  toggles: Array<{ id: string; enable: boolean }>;
  failOnEnable?: string;
}

function fakeWatch(state: FakeWatchState): WatchClient {
  return {
    async getFlows(): Promise<FlowsResponse> {
      return { rev: "rev-1", flows: state.flows };
    },
    async debugToggle(id, enable): Promise<void> {
      state.toggles.push({ id, enable });
      if (enable && state.failOnEnable === id) {
        throw new Error(`enable failed for ${id}`);
      }
    },
  };
}

function debugFlows(): NodeRedNode[] {
  return [
    { id: "tab_1", type: "tab", label: "Main" },
    { id: "d_disabled", type: "debug", z: "tab_1", active: false },
    { id: "d_absent", type: "debug", z: "tab_1" },
    { id: "d_active", type: "debug", z: "tab_1", active: true },
    { id: "d_other", type: "debug", z: "tab_1", active: false },
    { id: "fn_1", type: "function", z: "tab_1" },
  ];
}

let tmp: string;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "watch-test-"));
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  rmSync(tmp, { recursive: true, force: true });
});

async function connectWatch(options: WatchToolsOptions): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity: STDIO_IDENTITY,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar, context) => registerWatchTools(registrar, context, options),
  });
  const client = new Client({ name: "watch-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

function baseState(overrides: Partial<FakeWatchState> = {}): FakeWatchState {
  return { flows: debugFlows(), toggles: [], ...overrides };
}

function baseOptions(state: FakeWatchState, overrides: Partial<WatchToolsOptions> = {}): WatchToolsOptions {
  return {
    client: fakeWatch(state),
    comms: new FakeComms(),
    connectTimeoutMs: 5,
    wait: async () => {},
    ...overrides,
  };
}

describe("watch tool registration", () => {
  it("registers watch at read tier with strict node_ids/seconds schema and is wired through registerAllTools", async () => {
    const state = baseState();
    const { client, registry } = await connectWatch(baseOptions(state));

    expect(registry.tierOf("watch")).toBe("read");

    const listed = await client.listTools();
    const watch = listed.tools.find((tool) => tool.name === "watch");
    const schema = watch?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["node_ids", "seconds"]);
    expect(schema.properties.node_ids).toMatchObject({ type: "array", minItems: 1 });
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
    expect(allRegistry.tierOf("watch")).toBe("read");
  });

  it("rejects unknown and non-debug node ids with ERR_SCHEMA_VALIDATION and performs no toggles", async () => {
    const state = baseState();
    const { client } = await connectWatch(baseOptions(state));

    const wrongType = await callTool(client, "watch", { node_ids: ["d_disabled", "fn_1"], seconds: 1 });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const missing = await callTool(client, "watch", { node_ids: ["d_disabled", "nope"], seconds: 1 });
    expect(missing.isError).toBe(true);
    expect(missing.json.code).toBe("ERR_SCHEMA_VALIDATION");

    expect(state.toggles).toEqual([]);
  });

  it("enforces seconds bounds, integer seconds, and non-empty node_ids with no toggles", async () => {
    const state = baseState();
    const { client } = await connectWatch(baseOptions(state));

    for (const args of [
      { node_ids: ["d_disabled"], seconds: 61 },
      { node_ids: ["d_disabled"], seconds: 0 },
      { node_ids: ["d_disabled"], seconds: 1.5 },
      { node_ids: [], seconds: 1 },
      { node_ids: ["", "d_disabled"], seconds: 1 },
    ]) {
      const result = await callTool(client, "watch", args);
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_SCHEMA_VALIDATION");
    }
    expect(state.toggles).toEqual([]);
  });
});

describe("watch capture and restore", () => {
  it("captures only requested debug node events and restores exact prior enabled state", async () => {
    const state = baseState();
    const comms = new FakeComms();
    const waitCalls: number[] = [];
    const { client } = await connectWatch(
      baseOptions(state, {
        comms,
        wait: async (ms) => {
          waitCalls.push(ms);
          comms.buffer.push("debug", "debug/d_disabled", { id: "d_disabled", msg: "hit" }, 1_000);
          comms.buffer.push("debug", "debug/d_other", { id: "d_other", msg: "unrelated" }, 1_100);
          comms.buffer.push(
            "status",
            "status/d_disabled",
            { id: "d_disabled", status: { text: "ok" } },
            1_150,
          );
          comms.buffer.push("debug", "debug/d_disabled", { id: "d_disabled", msg: "second" }, 1_200);
          comms.buffer.push("debug", "debug/d_absent", { id: "d_absent", msg: "unwatched" }, 1_300);
        },
      }),
    );

    const result = await callTool(client, "watch", { node_ids: ["d_disabled", "d_active"], seconds: 2 });
    expect(result.isError).toBe(false);
    expect(waitCalls).toEqual([2_000]);
    expect(state.toggles).toEqual([
      { id: "d_disabled", enable: true },
      { id: "d_disabled", enable: false },
    ]);
    expect(result.json).toMatchObject({
      connected: true,
      seconds: 2,
      node_ids: ["d_disabled", "d_active"],
      count: 2,
      dropped: 0,
    });
    const events = result.json.events as Array<Record<string, unknown>>;
    expect(events.map((event) => event.id)).toEqual(["d_disabled", "d_disabled"]);
    expect(events.map((event) => event.msg)).toEqual(["hit", "second"]);
    expect(events[0]).toMatchObject({
      timestamp: new Date(1_000).toISOString(),
      topic: "debug/d_disabled",
    });
    expect(result.json.restored).toEqual({
      nodes: [
        { id: "d_disabled", prior_active: false, restored_active: false, toggled: true },
        { id: "d_active", prior_active: true, restored_active: true, toggled: false },
      ],
      toggled_count: 1,
    });
  });

  it("treats absent active as enabled and skips toggling absent/already-active nodes", async () => {
    const state = baseState();
    const { client } = await connectWatch(baseOptions(state));

    const result = await callTool(client, "watch", {
      node_ids: ["d_absent", "d_active"],
      seconds: 1,
    });
    expect(result.isError).toBe(false);
    expect(state.toggles).toEqual([]);
    expect(result.json.restored).toEqual({
      nodes: [
        { id: "d_absent", prior_active: true, restored_active: true, toggled: false },
        { id: "d_active", prior_active: true, restored_active: true, toggled: false },
      ],
      toggled_count: 0,
    });
  });

  it("restores every attempted node, including the failing enable, after an ambiguous enable failure", async () => {
    const state = baseState({ failOnEnable: "d_other" });
    const waitCalls: number[] = [];
    const { client } = await connectWatch(
      baseOptions(state, {
        wait: async (ms) => {
          waitCalls.push(ms);
        },
      }),
    );

    const result = await callTool(client, "watch", {
      node_ids: ["d_disabled", "d_other"],
      seconds: 5,
    });
    expect(result.isError).toBe(true);
    expect(String(result.json.message)).toContain("enable failed for d_other");
    expect(waitCalls).toEqual([]);
    expect(state.toggles).toEqual([
      { id: "d_disabled", enable: true },
      { id: "d_other", enable: true },
      { id: "d_disabled", enable: false },
      { id: "d_other", enable: false },
    ]);
  });

  it("restores on a timeout/error during the capture window with the max 60 second window", async () => {
    const state = baseState();
    const waitCalls: number[] = [];
    const { client } = await connectWatch(
      baseOptions(state, {
        wait: async (ms) => {
          waitCalls.push(ms);
          throw new Error("watch window timeout");
        },
      }),
    );

    const result = await callTool(client, "watch", { node_ids: ["d_disabled"], seconds: 60 });
    expect(result.isError).toBe(true);
    expect(String(result.json.message)).toContain("watch window timeout");
    expect(waitCalls).toEqual([60_000]);
    expect(state.toggles).toEqual([
      { id: "d_disabled", enable: true },
      { id: "d_disabled", enable: false },
    ]);
  });

  it("returns the debug dropped count from the ring buffer", async () => {
    const state = baseState();
    const comms = new FakeComms(new CommsRingBuffer({ maxEntriesPerCategory: 1 }));
    const { client } = await connectWatch(
      baseOptions(state, {
        comms,
        wait: async () => {
          comms.buffer.push("debug", "debug/d_disabled", { id: "d_disabled", msg: "one" }, 1_000);
          comms.buffer.push("debug", "debug/d_disabled", { id: "d_disabled", msg: "two" }, 1_100);
        },
      }),
    );

    const result = await callTool(client, "watch", { node_ids: ["d_disabled"], seconds: 1 });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ connected: true, count: 1, dropped: 1 });
  });

  it("fails without toggling any node when /comms is unavailable", async () => {
    const state = baseState();
    const comms = new FakeComms();
    comms.state = "reconnecting";
    comms.lastError = new Error("connection refused");
    const { client } = await connectWatch(baseOptions(state, { comms }));

    const result = await callTool(client, "watch", { node_ids: ["d_disabled"], seconds: 1 });
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({
      upstream: true,
      method: "WS",
      path: "/comms",
      state: "reconnecting",
    });
    expect(state.toggles).toEqual([]);
  });
});

describe("watch window on shutdown", () => {
  it("ends the capture early, restores toggled debug nodes and flags the interruption", async () => {
    const state = baseState();
    const gate = new ShutdownGate();
    const { client } = await connectWatch({
      client: fakeWatch(state),
      comms: new FakeComms(),
      connectTimeoutMs: 5,
      gate,
    });

    const call = callTool(client, "watch", { node_ids: ["d_disabled"], seconds: 60 });
    for (let i = 0; i < 200 && state.toggles.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(state.toggles).toEqual([{ id: "d_disabled", enable: true }]);
    gate.requestShutdown();

    const result = await call;
    expect(result.isError).toBe(false);
    expect(result.json.interrupted_by_shutdown).toBe(true);
    expect(state.toggles).toEqual([
      { id: "d_disabled", enable: true },
      { id: "d_disabled", enable: false },
    ]);
    expect(result.json.restored).toMatchObject({ toggled_count: 1 });
  });
});
