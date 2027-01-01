import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import { ChitGatewayClient, type FetchLike } from "../../src/chit/client.js";
import { CommsRingBuffer } from "../../src/comms/buffer.js";
import type { CommsState } from "../../src/comms/client.js";
import { protectedFlows as protectedFlowsFromEnv } from "../../src/config/protected.js";
import type { DeployExecutorClient } from "../../src/deploy/executor.js";
import { ChitApprovalBackend, DeployStateStore, type Executor } from "../../src/deploy/state.js";
import type { FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode, PostFlowsRequest } from "../../src/nodered/types.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { SnapshotStore } from "../../src/snapshots/store.js";
import { ToolRegistry } from "../../src/tiers.js";
import type { CommsClientLike } from "../../src/tools/comms.js";
import { registerDeployTools, type DeployToolsOptions } from "../../src/tools/deploy.js";
import type { PatchSchemaSource } from "../../src/draft/patch.js";
import { registerDraftTools } from "../../src/tools/draft.js";

const OWNER = "deployer";
const BASE_REV = "rev-1";
const DEPLOY_IDENTITY: ClientIdentity = { client: OWNER, tier: "deploy" };
const STAGE_IDENTITY: ClientIdentity = { client: "stager", tier: "stage" };

function baseFlows(): NodeRedNode[] {
  return [
    { id: "tab1", type: "tab", label: "Test Tab" },
    { id: "n1", type: "inject", z: "tab1", name: "Start", wires: [["n2"]] },
    { id: "n2", type: "debug", z: "tab1", name: "Out", wires: [[]] },
  ];
}

function changedFlows(): NodeRedNode[] {
  return baseFlows().map((node) => (node.id === "n2" ? { ...node, name: "Changed Out" } : node));
}

class StubExecutor implements Executor {
  count = 0;

  async execute(): Promise<void> {
    this.count += 1;
  }
}

class FailingExecutor implements Executor {
  async execute(): Promise<void> {
    throw new Error("boom");
  }
}

class PostDeployErrorExecutor implements Executor {
  async execute(): Promise<void> {
    throw new McpError("ERR_POST_DEPLOY_ERRORS", "post-deploy errors on touched node", {
      deploy_id: "deploy-1",
      snapshot_id: "snap-1",
      rev_after: "rev-2",
      errors: [{ topic: "debug/n2", data: { level: 40 } }],
      rollback: { tool: "rollback", args: { snapshot_id: "snap-1" } },
    });
  }
}

function fakeComms(): CommsClientLike {
  const state: CommsState = "connected";
  return {
    buffer: new CommsRingBuffer(),
    state,
    start() {},
    stop() {},
    async waitForConnected() {
      return true;
    },
  };
}

function initSnapshotRepo(dir: string): void {
  mkdirSync(dir);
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

interface ToolResponse {
  isError: boolean;
  text: string;
  json: Record<string, unknown>;
}

let tmp: string;
let now: number;
let draftStore: DraftStore;
let stateStore: DeployStateStore;
let executor: StubExecutor;
let flowCalls: string[];
let savedApprovalEnv: string | undefined;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deploy-tools-test-"));
  now = 1_700_000_000_000;
  draftStore = new DraftStore({
    dir: join(tmp, "drafts"),
    now: () => now,
    sweepIntervalMs: 0,
  });
  stateStore = new DeployStateStore({ dir: join(tmp, "deploys") });
  executor = new StubExecutor();
  flowCalls = [];
  cleanup = [];
  savedApprovalEnv = process.env.DEPLOY_APPROVAL;
  delete process.env.DEPLOY_APPROVAL;
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  draftStore.close();
  if (savedApprovalEnv === undefined) delete process.env.DEPLOY_APPROVAL;
  else process.env.DEPLOY_APPROVAL = savedApprovalEnv;
  rmSync(tmp, { recursive: true, force: true });
});

function beginDraft(): string {
  return draftStore.begin({
    owner: { client: OWNER, tier: "deploy" },
    base_rev: BASE_REV,
    flows: changedFlows(),
    description: "deploy tools test",
  }).draft_id;
}

function fakeFlowSource(): FlowSource {
  return {
    async getFlows() {
      flowCalls.push("getFlows");
      return { rev: BASE_REV, flows: baseFlows() };
    },
  };
}

function baseOptions(overrides: Partial<DeployToolsOptions> = {}): DeployToolsOptions {
  return {
    store: draftStore,
    client: fakeFlowSource(),
    stateStore,
    executor,
    now: () => now,
    pollIntervalMs: 1000,
    sleep: async (ms: number) => {
      now += ms;
      await Promise.resolve();
    },
    protectedFlows: () => new Set(),
    schemas: {
      get: async () => ({ defaults: {}, credentials: [], inputs: 1, outputs: { dynamic: false, count: 8 } }),
    },
    ...overrides,
  };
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
  options: DeployToolsOptions,
): Promise<{ client: Client; registry: ToolRegistry }> {
  const registry = new ToolRegistry();
  const server = createMcpServer({
    identity,
    registry,
    audit: new AuditLog(join(tmp, "audit.jsonl")),
    registerTools: (registrar: ToolRegistrar, context: ServerContext) => {
      registerDeployTools(registrar, context, options);
      registerDraftTools(registrar, context, {
        store: options.store,
        client: options.client,
        schemas: options.schemas as unknown as PatchSchemaSource | undefined,
        protectedFlows: options.protectedFlows,
      });
    },
  });
  const client = new Client({ name: "deploy-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, registry };
}

function fakeChitFetch(status: string, reason?: string): FetchLike {
  return async (_input, init) => {
    const method = init?.method ?? "GET";
    const payload =
      method === "POST"
        ? { request_id: "req-1", status: "pending" }
        : { request_id: "req-1", status, ...(reason ? { reason } : {}) };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("deploy tool registration", () => {
  it("registers draft_deploy and await_deploy at deploy tier with declared schemas", async () => {
    const { client, registry } = await connect(DEPLOY_IDENTITY, baseOptions());

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["draft_deploy", "await_deploy"]));
    expect(registry.tierOf("draft_deploy")).toBe("deploy");
    expect(registry.tierOf("await_deploy")).toBe("deploy");

    const deployTool = listed.tools.find((tool) => tool.name === "draft_deploy");
    const deploySchema = deployTool?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(deploySchema.type).toBe("object");
    expect(Object.keys(deploySchema.properties).sort()).toEqual(["deployment_type", "draft_id", "note"]);
    expect(deploySchema.required?.sort()).toEqual(["draft_id", "note"]);
    expect(deploySchema.properties.deployment_type).toMatchObject({
      enum: ["nodes", "flows", "full"],
    });

    const awaitTool = listed.tools.find((tool) => tool.name === "await_deploy");
    const awaitSchema = awaitTool?.inputSchema as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(Object.keys(awaitSchema.properties).sort()).toEqual(["deploy_id", "timeout_s"]);
    expect(awaitSchema.required).toEqual(["deploy_id"]);
    expect(awaitSchema.properties.timeout_s).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 600,
    });
  });

  it("forbids a stage-tier token on both deploy tools before any work", async () => {
    const draftId = beginDraft();
    const { client } = await connect(STAGE_IDENTITY, baseOptions());

    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "stage token",
    });
    expect(deploy.isError).toBe(true);
    expect(deploy.json.code).toBe("ERR_TIER_FORBIDDEN");

    const awaitResult = await callTool(client, "await_deploy", {
      deploy_id: "any-deploy-id",
      timeout_s: 25,
    });
    expect(awaitResult.isError).toBe(true);
    expect(awaitResult.json.code).toBe("ERR_TIER_FORBIDDEN");

    expect(flowCalls).toHaveLength(0);
    expect(executor.count).toBe(0);
  });

  it("deploy-tier token proceeds with the default none backend and executes once on await_deploy", async () => {
    const draftId = beginDraft();
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions());

    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "via tool",
    });
    expect(deploy.isError).toBe(false);
    expect(deploy.json.status).toBe("pending");
    expect(typeof deploy.json.deploy_id).toBe("string");
    expect(deploy.json.chit_request_id).toBeUndefined();
    expect(deploy.json.preview).toMatchObject({ changed: true });
    expect(flowCalls).toEqual(["getFlows"]);
    expect(executor.count).toBe(0);

    const deployId = String(deploy.json.deploy_id);
    const awaited = await callTool(client, "await_deploy", { deploy_id: deployId, timeout_s: 25 });
    expect(awaited.isError).toBe(false);
    expect(awaited.json.status).toBe("executed");
    expect(executor.count).toBe(1);

    const again = await callTool(client, "await_deploy", { deploy_id: deployId, timeout_s: 25 });
    expect(again.isError).toBe(false);
    expect(again.json.status).toBe("executed");
    expect(executor.count).toBe(1);
  });

  it("audits a failed deploy as a non-ok outcome while still returning its status", async () => {
    const draftId = beginDraft();
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions({ executor: new FailingExecutor() }));

    const deploy = await callTool(client, "draft_deploy", { draft_id: draftId, note: "failing deploy" });
    expect(deploy.isError).toBe(false);
    const awaited = await callTool(client, "await_deploy", {
      deploy_id: deploy.json.deploy_id,
      timeout_s: 25,
    });
    expect(awaited.isError).toBe(false);
    expect(awaited.json.status).toBe("failed");

    const outcomes = readFileSync(join(tmp, "audit.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { tool: string; outcome: string })
      .filter((entry) => entry.tool === "await_deploy")
      .map((entry) => entry.outcome);
    expect(outcomes).toEqual(["intent", "failed"]);
  });

  it("default executor snapshots, applies the draft and executes through await_deploy", async () => {
    const draftId = beginDraft();
    const repoPath = join(tmp, "snapshots");
    initSnapshotRepo(repoPath);
    const snapshotStore = new SnapshotStore({ repoPath });
    const live = { rev: BASE_REV, flows: baseFlows(), postCalls: 0 };
    const deployClient: DeployExecutorClient = {
      async getFlows() {
        return { rev: live.rev, flows: live.flows };
      },
      async postFlows(input: PostFlowsRequest) {
        live.postCalls += 1;
        live.rev = "rev-2";
        live.flows = input.flows;
        return { rev: "rev-2" };
      },
      async getRuntimeState() {
        return { state: "start" as const };
      },
    };
    const options = baseOptions({
      deployClient,
      snapshotStore,
      comms: fakeComms(),
      healthWatchMs: 20,
      healthPollIntervalMs: 10,
    });
    delete options.executor;
    const { client } = await connect(DEPLOY_IDENTITY, options);

    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "via default executor",
    });
    expect(deploy.isError).toBe(false);
    expect(deploy.json.status).toBe("pending");

    const awaited = await callTool(client, "await_deploy", {
      deploy_id: deploy.json.deploy_id,
      timeout_s: 25,
    });
    expect(awaited.isError).toBe(false);
    expect(awaited.json.status).toBe("executed");
    expect(awaited.json.rev_after).toBe("rev-2");
    expect(typeof awaited.json.snapshot_id).toBe("string");
    expect(awaited.json.health_watch).toEqual({ skipped: false, watched_ms: 20 });
    expect(live.postCalls).toBe(1);
    const snapshots = snapshotStore.listSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.note).toBe("via default executor");
  });

  it("await_deploy surfaces ERR_POST_DEPLOY_ERRORS with rollback details while persisting snapshot_id", async () => {
    const draftId = beginDraft();
    const { client } = await connect(
      DEPLOY_IDENTITY,
      baseOptions({ executor: new PostDeployErrorExecutor() }),
    );

    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "post deploy error",
    });
    expect(deploy.isError).toBe(false);

    const deployId = String(deploy.json.deploy_id);
    const awaited = await callTool(client, "await_deploy", { deploy_id: deployId, timeout_s: 25 });
    expect(awaited.isError).toBe(true);
    expect(awaited.json.code).toBe("ERR_POST_DEPLOY_ERRORS");
    expect(awaited.json.details).toMatchObject({
      snapshot_id: "snap-1",
      rollback: { tool: "rollback", args: { snapshot_id: "snap-1" } },
    });
    const persisted = stateStore.get(deployId);
    expect(persisted?.status).toBe("failed");
    expect(persisted?.snapshot_id).toBe("snap-1");
    expect(persisted?.rev_after).toBe("rev-2");
  });

  it("rejects malformed arguments with ERR_SCHEMA_VALIDATION", async () => {
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions());
    const missingNote = await callTool(client, "draft_deploy", { draft_id: "draft-1" });
    expect(missingNote.isError).toBe(true);
    expect(missingNote.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const tooLong = await callTool(client, "await_deploy", {
      deploy_id: "deploy-1",
      timeout_s: 601,
    });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const reloadDeploy = await callTool(client, "draft_deploy", {
      draft_id: "draft-1",
      deployment_type: "reload",
      note: "reload is gone",
    });
    expect(reloadDeploy.isError).toBe(true);
    expect(reloadDeploy.json.code).toBe("ERR_SCHEMA_VALIDATION");

    const reloadValidate = await callTool(client, "draft_validate", {
      draft_id: "draft-1",
      deployment_type: "reload",
    });
    expect(reloadValidate.isError).toBe(true);
    expect(reloadValidate.json.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("chit backend denial surfaces ERR_APPROVAL_DENIED through the tool and never executes", async () => {
    const draftId = beginDraft();
    const backend = new ChitApprovalBackend(
      new ChitGatewayClient({
        baseUrl: "http://chit.test",
        token: "chit-token",
        fetch: fakeChitFetch("denied", "nope"),
      }),
    );
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions({ backend }));

    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "chit tool",
    });
    expect(deploy.isError).toBe(false);
    expect(deploy.json.status).toBe("pending");
    expect(deploy.json.chit_request_id).toBe("req-1");

    const awaited = await callTool(client, "await_deploy", {
      deploy_id: deploy.json.deploy_id,
      timeout_s: 25,
    });
    expect(awaited.isError).toBe(true);
    expect(awaited.json.code).toBe("ERR_APPROVAL_DENIED");
    expect(executor.count).toBe(0);
  });

  it("refuses protected flows with ERR_PROTECTED_FLOW at every tier below admin, Chit off", async () => {
    const draftId = beginDraft();
    for (const identity of [DEPLOY_IDENTITY, { client: OWNER, tier: "admin" } as ClientIdentity]) {
      const { client } = await connect(identity, baseOptions({ protectedFlows: () => new Set(["tab1"]) }));
      const deploy = await callTool(client, "draft_deploy", {
        draft_id: draftId,
        note: "via tool",
      });
      expect(deploy.isError).toBe(true);
      expect(deploy.json.code).toBe("ERR_PROTECTED_FLOW");
      expect(deploy.json.details).toMatchObject({
        draft_id: draftId,
        protected_tabs: ["tab1"],
        backend: "none",
      });
      expect(executor.count).toBe(0);
    }
    expect(flowCalls).toEqual(["getFlows", "getFlows"]);
  });

  it("refuses deploy when the allowlist is unset or empty and allows explicit opt-out", async () => {
    const draftId = beginDraft();
    for (const env of [{}, { NODE_RED_PROTECTED_FLOWS: "" }]) {
      const { client } = await connect(
        DEPLOY_IDENTITY,
        baseOptions({ protectedFlows: () => protectedFlowsFromEnv(env) }),
      );
      const deploy = await callTool(client, "draft_deploy", {
        draft_id: draftId,
        note: "no allowlist",
      });
      expect(deploy.isError).toBe(true);
      expect(deploy.json.code).toBe("ERR_PROTECTED_FLOW");
      expect(deploy.json.details).toMatchObject({
        draft_id: draftId,
        protected_tabs: ["tab1"],
        backend: "none",
      });
      expect(executor.count).toBe(0);
    }

    const { client } = await connect(
      DEPLOY_IDENTITY,
      baseOptions({
        protectedFlows: () => protectedFlowsFromEnv({ NODE_RED_PROTECTED_FLOWS: "none" }),
      }),
    );
    const optedOut = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "opt out",
    });
    expect(optedOut.isError).toBe(false);
    expect(optedOut.json.status).toBe("pending");
  });

  it("requires a protected-flow note flag with the Chit backend enabled", async () => {
    const draftId = beginDraft();
    const backend = new ChitApprovalBackend(
      new ChitGatewayClient({
        baseUrl: "http://chit.test",
        token: "chit-token",
        fetch: fakeChitFetch("approved"),
      }),
    );
    const { client } = await connect(
      DEPLOY_IDENTITY,
      baseOptions({ backend, protectedFlows: () => new Set(["tab1"]) }),
    );

    const unflagged = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "via tool",
    });
    expect(unflagged.isError).toBe(true);
    expect(unflagged.json.code).toBe("ERR_PROTECTED_FLOW");
    expect(unflagged.json.details).toMatchObject({
      draft_id: draftId,
      protected_tabs: ["tab1"],
      backend: "chit",
    });
    expect(executor.count).toBe(0);

    const flagged = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "protected: via tool",
    });
    expect(flagged.isError).toBe(false);
    expect(flagged.json.status).toBe("pending");
    expect(flagged.json.chit_request_id).toBe("req-1");
    const preview = flagged.json.preview as { flows: Array<{ flow_id: string; protected: boolean }> };
    expect(preview.flows.find((flow) => flow.flow_id === "tab1")?.protected).toBe(true);
  });

  it("fails closed when the allowlist grows while a deploy is pending", async () => {
    const draftId = beginDraft();
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions());
    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "via tool",
    });
    expect(deploy.isError).toBe(false);
    const deployId = String(deploy.json.deploy_id);

    const grown = await connect(DEPLOY_IDENTITY, baseOptions({ protectedFlows: () => new Set(["tab1"]) }));
    const awaited = await callTool(grown.client, "await_deploy", { deploy_id: deployId, timeout_s: 25 });
    expect(awaited.isError).toBe(true);
    expect(awaited.json.code).toBe("ERR_PROTECTED_FLOW");
    expect(awaited.json.details).toMatchObject({
      deploy_id: deployId,
      protected_tabs: ["tab1"],
      backend: "none",
    });
    expect(executor.count).toBe(0);
  });
});

describe("draft validation parity", () => {
  const requiredInjectSchemas = {
    get: async (type: string) =>
      type === "inject"
        ? { defaults: { topic: { required: true } }, credentials: [], inputs: 0, outputs: 1 }
        : type === "debug"
          ? { defaults: {}, credentials: [], inputs: 1, outputs: 0 }
          : undefined,
  };

  it("draft_validate and draft_deploy report the same errors for the same draft", async () => {
    const draftId = draftStore.begin({
      owner: { client: OWNER, tier: "deploy" },
      base_rev: BASE_REV,
      flows: baseFlows().map((node) => (node.id === "n1" ? { ...node, name: "Renamed start" } : node)),
      description: "parity",
    }).draft_id;
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions({ schemas: requiredInjectSchemas }));
    const validated = await callTool(client, "draft_validate", { draft_id: draftId });
    expect(validated.isError).toBe(false);
    expect(validated.json.ok).toBe(false);
    const errors = validated.json.errors as Array<Record<string, unknown>>;
    expect(errors.length).toBeGreaterThan(0);
    const deploy = await callTool(client, "draft_deploy", { draft_id: draftId, note: "parity" });
    expect(deploy.isError).toBe(true);
    expect(deploy.json.code).toBe("ERR_SCHEMA_VALIDATION");
    const details = deploy.json.details as { errors: unknown };
    expect(details.errors).toEqual(errors);
    expect(executor.count).toBe(0);
  });

  it("refuses draft_deploy when the client cannot serve a palette", async () => {
    const { client } = await connect(DEPLOY_IDENTITY, baseOptions({ schemas: undefined }));
    const deploy = await callTool(client, "draft_deploy", { draft_id: beginDraft(), note: "no palette" });
    expect(deploy.isError).toBe(true);
    expect(deploy.json.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(String(deploy.json.message)).toMatch(/palette schemas cannot be loaded/);
    expect(executor.count).toBe(0);
  });
});
