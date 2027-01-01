import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import { CommsRingBuffer } from "../../src/comms/buffer.js";
import type { CommsState } from "../../src/comms/client.js";
import { protectedFlows as protectedFlowsFromEnv } from "../../src/config/protected.js";
import type { DeployExecutorClient } from "../../src/deploy/executor.js";
import { PendingApprovalStore } from "../../src/deploy/approvals.js";
import type { ApprovalBackend, ApprovalTicket } from "../../src/deploy/state.js";
import { NodeRedClient } from "../../src/nodered/client.js";
import type {
  FlowsResponse,
  NodeRedNode,
  PostFlowsRequest,
  RuntimeStateResponse,
} from "../../src/nodered/types.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { SnapshotStore } from "../../src/snapshots/store.js";
import { ToolRegistry } from "../../src/tiers.js";
import type { CommsClientLike } from "../../src/tools/comms.js";
import { registerInjectTools, type InjectToolsOptions } from "../../src/tools/inject.js";
import { registerAllTools } from "../../src/tools/index.js";
import { startMockNodeRed, type MockNodeRed } from "../mock-nodered.js";

const STAGE_IDENTITY: ClientIdentity = { client: "stager", tier: "stage" };
const DEPLOY_IDENTITY: ClientIdentity = { client: "deployer", tier: "deploy" };
const READ_IDENTITY: ClientIdentity = { client: "reader", tier: "read" };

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

function initSnapshotRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: dir },
  );
}

class FakeComms implements CommsClientLike {
  readonly buffer = new CommsRingBuffer();
  state: CommsState = "connected";

  start(): void {
    this.state = "connected";
  }

  stop(): void {
    this.state = "stopped";
  }

  async waitForConnected(): Promise<boolean> {
    return this.state === "connected";
  }
}

class DeniedBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  requests = 0;

  async requestApproval(): Promise<ApprovalTicket> {
    this.requests += 1;
    return { status: "denied", chit_request_id: "chit-9", reason: "not now" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: "denied", chit_request_id: "chit-9", reason: "not now" };
  }
}

class PendingBackend implements ApprovalBackend {
  readonly kind = "chit" as const;

  async requestApproval(): Promise<ApprovalTicket> {
    return { status: "pending", chit_request_id: "chit-10" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: "pending", chit_request_id: "chit-10" };
  }
}

class SwitchableBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  requests = 0;
  status: "pending" | "approved" = "pending";

  async requestApproval(): Promise<ApprovalTicket> {
    this.requests += 1;
    return { status: "pending", chit_request_id: "chit-11" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: this.status, chit_request_id: "chit-11" };
  }
}

function tabFlows(): NodeRedNode[] {
  return [
    { id: "tab_safe", type: "tab", label: "Safe" },
    { id: "inj_safe", type: "inject", z: "tab_safe", name: "Tick", wires: [[]] },
    { id: "tab_heating", type: "tab", label: "Heating" },
    { id: "inj_heating", type: "inject", z: "tab_heating", name: "Boost", wires: [[]] },
    { id: "tab_flagged", type: "tab", label: "Flagged", protected: true },
    { id: "inj_flagged", type: "inject", z: "tab_flagged", name: "Flagged", wires: [[]] },
    { id: "tab_allow", type: "tab", label: "Allowlist target" },
    { id: "inj_allow", type: "inject", z: "tab_allow", name: "Allow", wires: [[]] },
    { id: "fn_safe", type: "function", z: "tab_safe", name: "Fn", func: "return msg;", wires: [[]] },
  ];
}

interface FakeState {
  flows: NodeRedNode[];
  rev: string;
  injectCalls: Array<{ id: string; payload: Record<string, unknown> | undefined }>;
  postCalls: number;
  postArgs?: PostFlowsRequest;
}

function fakeClient(state: FakeState): DeployExecutorClient & {
  getFlows(): Promise<FlowsResponse>;
  inject(id: string, payload?: Record<string, unknown>): Promise<void>;
} {
  return {
    async getFlows() {
      return { rev: state.rev, flows: state.flows };
    },
    async inject(id, payload) {
      state.injectCalls.push({ id, payload });
    },
    async postFlows(input) {
      state.postCalls += 1;
      state.postArgs = input;
      state.flows = input.flows;
      state.rev = "rev-after";
      return { rev: "rev-after" };
    },
    async getRuntimeState(): Promise<RuntimeStateResponse> {
      return { state: "start" };
    },
  };
}

let tmp: string;
let snapshotRepo: string;
let now: number;
let mock: MockNodeRed | undefined;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "inject-tools-test-"));
  snapshotRepo = join(tmp, "node-red-flows");
  initSnapshotRepo(snapshotRepo);
  now = 1_700_000_000_000;
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  await mock?.close();
  mock = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

async function connect(
  identity: ClientIdentity,
  options: InjectToolsOptions,
  register: (registrar: ToolRegistrar, context: ServerContext) => void = (registrar, context) =>
    registerInjectTools(registrar, context, options),
): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: register,
  });
  const client = new Client({ name: "inject-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

function baseOptions(state: FakeState, overrides: Partial<InjectToolsOptions> = {}): InjectToolsOptions {
  return {
    client: fakeClient(state),
    pendingStore: new PendingApprovalStore({ dir: join(tmp, "approvals") }),
    comms: () => {
      const comms = new FakeComms();
      return comms;
    },
    eventWindowMs: 0,
    healthWatchMs: 0,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      await Promise.resolve();
    },
    protectedFlows: () => new Set(),
    ...overrides,
  };
}

describe("inject tool registration", () => {
  it("registers trigger_inject at stage and rollback at deploy with their schemas", async () => {
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client, registry } = await connect(STAGE_IDENTITY, baseOptions(state));

    expect(registry.tierOf("trigger_inject")).toBe("stage");
    expect(registry.tierOf("rollback")).toBe("deploy");

    const listed = await client.listTools();
    const trigger = listed.tools.find((tool) => tool.name === "trigger_inject");
    const triggerSchema = trigger?.inputSchema as {
      type: string;
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(triggerSchema.properties).sort()).toEqual(["id", "payload"]);
    expect(triggerSchema.required).toEqual(["id"]);

    const rollback = listed.tools.find((tool) => tool.name === "rollback");
    const rollbackSchema = rollback?.inputSchema as {
      type: string;
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(rollbackSchema.properties).sort()).toEqual([
      "acknowledge_changes",
      "note",
      "request_id",
      "snapshot_id",
    ]);
    expect(rollbackSchema.required).toBeUndefined();
  });

  it("is wired through registerAllTools", async () => {
    const registry = new ToolRegistry();
    const context: ServerContext = {
      identity: STAGE_IDENTITY,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registry,
    };
    registerAllTools(
      {
        registerTool: (definition) => {
          registry.register(definition.name, definition.tier);
        },
      },
      context,
    );
    expect(registry.tierOf("trigger_inject")).toBe("stage");
    expect(registry.tierOf("rollback")).toBe("deploy");
    expect(registry.tierOf("list_snapshots")).toBe("read");
  });

  it("forbids a read token on trigger_inject and a stage token on rollback", async () => {
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };

    const readConn = await connect(READ_IDENTITY, baseOptions(state));
    const trigger = await callTool(readConn.client, "trigger_inject", { id: "inj_safe" });
    expect(trigger.isError).toBe(true);
    expect(trigger.json.code).toBe("ERR_TIER_FORBIDDEN");
    expect(state.injectCalls).toHaveLength(0);

    const stageConn = await connect(STAGE_IDENTITY, baseOptions(state));
    const rollback = await callTool(stageConn.client, "rollback", {});
    expect(rollback.isError).toBe(true);
    expect(rollback.json.code).toBe("ERR_TIER_FORBIDDEN");
    expect(state.postCalls).toBe(0);
  });
});

describe("trigger_inject", () => {
  it("refuses a protected tab by protected flag, by allowlist id and by allowlist label, with no inject POST", async () => {
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      STAGE_IDENTITY,
      baseOptions(state, { protectedFlows: () => new Set(["tab_allow", "Heating"]) }),
    );

    for (const id of ["inj_heating", "inj_flagged", "inj_allow"]) {
      const result = await callTool(client, "trigger_inject", { id });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_PROTECTED_FLOW");
    }
    expect(state.injectCalls).toHaveLength(0);
  });

  it("fires an unprotected inject node when the allowlist does not match it", async () => {
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      STAGE_IDENTITY,
      baseOptions(state, { protectedFlows: () => new Set(["tab_allow", "Heating"]) }),
    );

    const result = await callTool(client, "trigger_inject", { id: "inj_safe" });
    expect(result.isError).toBe(false);
    expect(state.injectCalls).toEqual([{ id: "inj_safe", payload: undefined }]);
  });

  it("refuses trigger_inject when the allowlist is unset or empty and fires with explicit opt-out", async () => {
    for (const env of [{}, { NODE_RED_PROTECTED_FLOWS: "" }]) {
      const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
      const { client } = await connect(
        STAGE_IDENTITY,
        baseOptions(state, { protectedFlows: () => protectedFlowsFromEnv(env) }),
      );
      const result = await callTool(client, "trigger_inject", { id: "inj_safe" });
      expect(result.isError).toBe(true);
      expect(result.json.code).toBe("ERR_PROTECTED_FLOW");
      expect(state.injectCalls).toHaveLength(0);
    }

    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      STAGE_IDENTITY,
      baseOptions(state, {
        protectedFlows: () => protectedFlowsFromEnv({ NODE_RED_PROTECTED_FLOWS: "none" }),
      }),
    );
    const result = await callTool(client, "trigger_inject", { id: "inj_safe" });
    expect(result.isError).toBe(false);
    expect(state.injectCalls).toEqual([{ id: "inj_safe", payload: undefined }]);
  });

  it("rejects a missing or non-inject node with a structured error and no inject POST", async () => {
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(STAGE_IDENTITY, baseOptions(state));

    const missing = await callTool(client, "trigger_inject", { id: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.json.code).toBe("ERR_CONFIG_REF_MISSING");

    const wrongType = await callTool(client, "trigger_inject", { id: "fn_safe" });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const badPayload = await callTool(client, "trigger_inject", { id: "inj_safe", payload: [1, 2] });
    expect(badPayload.isError).toBe(true);
    expect(badPayload.json.code).toBe("ERR_SCHEMA_VALIDATION");

    expect(state.injectCalls).toHaveLength(0);
  });

  it("refuses an inject node inside a subflow instanced on a protected tab, and fires one on a safe tab", async () => {
    const flows: NodeRedNode[] = [
      ...tabFlows(),
      { id: "tab_safe_2", type: "tab", label: "Safe two" },
      { id: "sf_sub", type: "subflow", name: "Shared subflow", in: [], out: [] },
      { id: "inj_sub", type: "inject", z: "sf_sub", name: "Subflow inject", wires: [[]] },
      { id: "inst_sub", type: "subflow:sf_sub", z: "tab_heating", name: "Heating instance" },
      { id: "sf_safe", type: "subflow", name: "Safe subflow", in: [], out: [] },
      { id: "inj_safe_sub", type: "inject", z: "sf_safe", name: "Safe subflow inject", wires: [[]] },
      { id: "inst_safe", type: "subflow:sf_safe", z: "tab_safe_2", name: "Safe instance" },
    ];
    const state: FakeState = { flows, rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      STAGE_IDENTITY,
      baseOptions(state, { protectedFlows: () => new Set(["Heating"]) }),
    );

    const refused = await callTool(client, "trigger_inject", { id: "inj_sub" });
    expect(refused.isError).toBe(true);
    expect(refused.json.code).toBe("ERR_PROTECTED_FLOW");
    expect(refused.json.details).toMatchObject({
      node_id: "inj_sub",
      flow_id: "tab_heating",
      subflow_id: "sf_sub",
      instance_id: "inst_sub",
      label: "Heating",
    });
    expect(state.injectCalls).toHaveLength(0);

    const allowed = await callTool(client, "trigger_inject", { id: "inj_safe_sub" });
    expect(allowed.isError).toBe(false);
    expect(state.injectCalls).toEqual([{ id: "inj_safe_sub", payload: undefined }]);
  });

  it("forwards the payload override to POST /inject/:id and returns captured /comms events", async () => {
    const comms = new FakeComms();
    mock = await startMockNodeRed((req) => {
      if (req.method === "GET" && req.path === "/flows") {
        return { body: { rev: "rev-1", flows: tabFlows() } };
      }
      if (req.method === "POST" && req.path === "/inject/inj_safe") {
        comms.buffer.push("debug", "debug/inj_safe", { id: "inj_safe", msg: "fired", level: 3 }, now);
        return { status: 200, body: { status: 200 } };
      }
      return { status: 404, body: {} };
    });
    const realClient = new NodeRedClient({ baseUrl: mock.baseUrl, token: "test-token" });
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      STAGE_IDENTITY,
      baseOptions(state, {
        client: realClient as unknown as InjectToolsOptions["client"],
        comms,
        eventWindowMs: 250,
        sleep: async (ms: number) => {
          now += ms;
          await Promise.resolve();
        },
      }),
    );

    const result = await callTool(client, "trigger_inject", {
      id: "inj_safe",
      payload: { payload: 2500, flag: true },
    });
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({
      injected: true,
      node_id: "inj_safe",
      flow_id: "tab_safe",
      payload_overridden: true,
    });

    const injectRequest = mock.requests.find(
      (req) => req.method === "POST" && req.path === "/inject/inj_safe",
    );
    expect(injectRequest).toBeDefined();
    expect(injectRequest?.headers["node-red-api-version"]).toBe("v2");
    expect(injectRequest?.headers["authorization"]).toBe("Bearer test-token");
    expect(injectRequest?.body).toEqual({
      __user_inject_props__: [
        { p: "payload", v: 2500, vt: "num" },
        { p: "flag", v: true, vt: "bool" },
      ],
    });

    const captured = result.json.captured as Record<string, unknown>;
    expect(captured).toMatchObject({ skipped: false, window_ms: 250, count: 1 });
    const events = captured.events as Array<Record<string, unknown>>;
    expect(events[0]).toMatchObject({ category: "debug", topic: "debug/inj_safe" });
  });

  it("forwards an empty inject body when no payload override is given", async () => {
    const comms = new FakeComms();
    mock = await startMockNodeRed((req) => {
      if (req.method === "GET" && req.path === "/flows") {
        return { body: { rev: "rev-1", flows: tabFlows() } };
      }
      if (req.method === "POST" && req.path === "/inject/inj_safe") return { status: 200 };
      return { status: 404, body: {} };
    });
    const realClient = new NodeRedClient({ baseUrl: mock.baseUrl, token: "test-token" });
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      STAGE_IDENTITY,
      baseOptions(state, {
        client: realClient as unknown as InjectToolsOptions["client"],
        comms,
        eventWindowMs: 0,
      }),
    );

    const result = await callTool(client, "trigger_inject", { id: "inj_safe" });
    expect(result.isError).toBe(false);
    expect(result.json.payload_overridden).toBe(false);
    expect(result.json.captured).toMatchObject({ skipped: true, reason: "event window disabled" });
    const injectRequest = mock.requests.find(
      (req) => req.method === "POST" && req.path === "/inject/inj_safe",
    );
    expect(injectRequest?.body).toEqual({});
  });
});

describe("rollback tool", () => {
  it("denies execution without approval and POSTs nothing", async () => {
    const store = new SnapshotStore({ repoPath: snapshotRepo, now: () => now });
    store.commitSnapshot({
      flows: tabFlows(),
      metadata: {
        caller: "deployer",
        tier: "deploy",
        note: "deploy",
        diff_summary: "0 added, 0 modified, 0 removed",
        deployment_type: "nodes",
        rev_before: "rev-0",
      },
    });
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const backend = new DeniedBackend();
    const { client } = await connect(
      DEPLOY_IDENTITY,
      baseOptions(state, { snapshotStore: store, backend, eventWindowMs: 0 }),
    );

    const denied = await callTool(client, "rollback", {});
    expect(denied.isError).toBe(true);
    expect(denied.json.code).toBe("ERR_APPROVAL_DENIED");
    expect(backend.requests).toBe(1);
    expect(state.postCalls).toBe(0);

    const pendingBackend = new PendingBackend();
    const pendingConn = await connect(
      DEPLOY_IDENTITY,
      baseOptions(state, {
        snapshotStore: store,
        backend: pendingBackend,
        approvalTimeoutMs: 200,
        pollIntervalMs: 100,
      }),
    );
    const pending = await callTool(pendingConn.client, "rollback", {});
    expect(pending.isError).toBe(false);
    expect(pending.json).toMatchObject({
      status: "pending",
      approval: { backend: "chit", status: "pending", chit_request_id: "chit-10" },
    });
    expect(typeof pending.json.request_id).toBe("string");
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  it("resumes a pending rollback approval with request_id and executes once approved", async () => {
    const store = new SnapshotStore({ repoPath: snapshotRepo, now: () => now });
    const target = store.commitSnapshot({
      flows: tabFlows(),
      metadata: {
        caller: "deployer",
        tier: "deploy",
        note: "deploy",
        diff_summary: "0 added, 0 modified, 0 removed",
        deployment_type: "nodes",
        rev_before: "rev-0",
      },
    });
    const state: FakeState = { flows: tabFlows(), rev: "rev-1", injectCalls: [], postCalls: 0 };
    const backend = new SwitchableBackend();
    const options = baseOptions(state, {
      snapshotStore: store,
      backend,
      approvalTimeoutMs: 200,
      pollIntervalMs: 100,
      eventWindowMs: 0,
    });
    const first = await connect(DEPLOY_IDENTITY, options);
    const pending = await callTool(first.client, "rollback", {});
    expect(pending.json.status).toBe("pending");
    expect(backend.requests).toBe(1);
    expect(state.postCalls).toBe(0);

    backend.status = "approved";
    const resumed = await callTool(first.client, "rollback", {
      request_id: pending.json.request_id,
    });
    expect(resumed.isError).toBe(false);
    expect(resumed.json).toMatchObject({
      restored_snapshot_id: target.id,
      approval: { backend: "chit", status: "approved", chit_request_id: "chit-11" },
    });
    expect(backend.requests).toBe(1);
    expect(state.postCalls).toBe(1);
  });

  it("executes with the v1 none backend and returns the safety + restored snapshot ids", async () => {
    const store = new SnapshotStore({ repoPath: snapshotRepo, now: () => now });
    const target = store.commitSnapshot({
      flows: tabFlows(),
      metadata: {
        caller: "deployer",
        tier: "deploy",
        note: "deploy",
        diff_summary: "0 added, 0 modified, 0 removed",
        deployment_type: "nodes",
        rev_before: "rev-0",
      },
    });
    const changed = tabFlows().map((node) => (node.id === "tab_safe" ? { ...node, label: "Changed" } : node));
    const state: FakeState = { flows: changed, rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      DEPLOY_IDENTITY,
      baseOptions(state, { snapshotStore: store, eventWindowMs: 0 }),
    );

    const result = await callTool(client, "rollback", {});
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({
      restored_snapshot_id: target.id,
      rev_before: "rev-1",
      rev_after: "rev-after",
      approval: { backend: "none", status: "approved" },
    });
    expect(typeof result.json.snapshot_id).toBe("string");
    expect(state.postCalls).toBe(1);
    expect(state.postArgs?.deploymentType).toBe("flows");
    expect(store.listSnapshots()).toHaveLength(2);
  });

  it("refuses a protected rollback with ERR_PROTECTED_FLOW, POSTs nothing and records the refusal in the audit log", async () => {
    const store = new SnapshotStore({ repoPath: snapshotRepo, now: () => now });
    const target = store.commitSnapshot({
      flows: tabFlows(),
      metadata: {
        caller: "deployer",
        tier: "deploy",
        note: "deploy",
        diff_summary: "0 added, 0 modified, 0 removed",
        deployment_type: "nodes",
        rev_before: "rev-0",
      },
    });
    const changed = tabFlows().map((node) => (node.id === "tab_safe" ? { ...node, label: "Changed" } : node));
    const state: FakeState = { flows: changed, rev: "rev-1", injectCalls: [], postCalls: 0 };
    const { client } = await connect(
      DEPLOY_IDENTITY,
      baseOptions(state, { snapshotStore: store, protectedFlows: () => new Set(["Safe"]) }),
    );

    const refused = await callTool(client, "rollback", {});
    expect(refused.isError).toBe(true);
    expect(refused.json.code).toBe("ERR_PROTECTED_FLOW");
    expect(refused.json.details).toMatchObject({
      restored_snapshot_id: target.id,
      protected_tabs: ["tab_safe"],
      backend: "none",
    });
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);

    const entries = readFileSync(join(tmp, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { tool: string; outcome: string; tier: string });
    const recorded = entries.filter((entry) => entry.tool === "rollback");
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({ outcome: "intent", tier: "deploy" });
    expect(recorded[1]).toMatchObject({ outcome: "ERR_PROTECTED_FLOW", tier: "deploy" });
  });
});
