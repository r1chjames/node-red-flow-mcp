import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog } from "../../src/audit.js";
import type { ClientIdentity } from "../../src/auth.js";
import { ChitGatewayClient, type FetchLike } from "../../src/chit/client.js";
import { ChitApprovalBackend, DeployStateStore, type Executor } from "../../src/deploy/state.js";
import type { FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import type { NodeRedNode } from "../../src/nodered/types.js";
import { createMcpServer, type ServerContext, type ToolRegistrar } from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerDeployTools, type DeployToolsOptions } from "../../src/tools/deploy.js";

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
    registerTools: (registrar: ToolRegistrar, context: ServerContext) =>
      registerDeployTools(registrar, context, options),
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
      enum: ["nodes", "flows", "full", "reload"],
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

  it("default executor is unconfigured and await_deploy records failed instead of executed", async () => {
    const draftId = beginDraft();
    const options = baseOptions();
    delete options.executor;
    const { client } = await connect(DEPLOY_IDENTITY, options);

    const deploy = await callTool(client, "draft_deploy", {
      draft_id: draftId,
      note: "default executor",
    });
    expect(deploy.isError).toBe(false);
    expect(deploy.json.status).toBe("pending");

    const awaited = await callTool(client, "await_deploy", {
      deploy_id: deploy.json.deploy_id,
      timeout_s: 25,
    });
    expect(awaited.isError).toBe(false);
    expect(awaited.json.status).toBe("failed");
    expect(String(awaited.json.error)).toMatch(/deploy executor not configured until #24/);
    expect(awaited.json.status).not.toBe("executed");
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
});
