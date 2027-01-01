import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvalBindingHash, ChitGatewayClient, type FetchLike } from "../../src/chit/client.js";
import { protectedFlows as protectedFlowsFromEnv } from "../../src/config/protected.js";
import { computeDraftDiff, credentialChangeDigest } from "../../src/diff/diff.js";
import type { FlowSource } from "../../src/draft/session.js";
import { DraftStore } from "../../src/draft/store.js";
import {
  approvalBackendFromEnv,
  awaitDeploy,
  ChitApprovalBackend,
  DeployStateStore,
  draftDeploy,
  NoneApprovalBackend,
  type DeployDeps,
  type DeploymentType,
  type Executor,
  type ExecutorContext,
  type ExecutorResult,
} from "../../src/deploy/state.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode } from "../../src/nodered/types.js";

const OWNER = "deployer";
const BASE_REV = "rev-1";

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
  readonly calls: ExecutorContext[] = [];

  async execute(context: ExecutorContext): Promise<void> {
    this.calls.push(context);
  }
}

class ResultExecutor implements Executor {
  result?: ExecutorResult;
  error?: unknown;
  calls = 0;

  async execute(): Promise<ExecutorResult | void> {
    this.calls += 1;
    if (this.error !== undefined) throw this.error;
    return this.result;
  }
}

interface FakeFetchCall {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

function fakeChitFetch(handler: (call: FakeFetchCall) => { status?: number; json: unknown }): {
  fetch: FetchLike;
  calls: FakeFetchCall[];
} {
  const calls: FakeFetchCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    const call: FakeFetchCall = { method, url: input, body };
    calls.push(call);
    const result = handler(call);
    return new Response(JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

function chitBackendWith(handler: (call: FakeFetchCall) => { status?: number; json: unknown }): {
  backend: ChitApprovalBackend;
  calls: FakeFetchCall[];
} {
  const fake = fakeChitFetch(handler);
  const client = new ChitGatewayClient({
    baseUrl: "http://chit.test",
    token: "chit-token",
    fetch: fake.fetch,
  });
  return { backend: new ChitApprovalBackend(client), calls: fake.calls };
}

async function expectMcpRejection(promise: Promise<unknown>, code: string): Promise<McpError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(McpError);
    const mcpError = err as McpError;
    expect(mcpError.code).toBe(code);
    return mcpError;
  }
  throw new Error(`expected rejection with ${code}`);
}

let tmp: string;
let now: number;
let draftStore: DraftStore;
let stateStore: DeployStateStore;
let executor: StubExecutor;
let live: { rev: string; flows: NodeRedNode[] };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deploy-state-test-"));
  now = 1_700_000_000_000;
  draftStore = new DraftStore({
    dir: join(tmp, "drafts"),
    now: () => now,
    sweepIntervalMs: 0,
  });
  stateStore = new DeployStateStore({ dir: join(tmp, "deploys") });
  executor = new StubExecutor();
  live = { rev: BASE_REV, flows: baseFlows() };
});

afterEach(() => {
  draftStore.close();
  rmSync(tmp, { recursive: true, force: true });
});

function beginDraft(flows: NodeRedNode[] = changedFlows()): string {
  return draftStore.begin({
    owner: { client: OWNER, tier: "deploy" },
    base_rev: BASE_REV,
    flows,
    description: "deploy state test",
  }).draft_id;
}

function makeDeps(overrides: Partial<DeployDeps> = {}): DeployDeps {
  const source: FlowSource = { getFlows: async () => ({ rev: live.rev, flows: live.flows }) };
  return {
    draftStore,
    client: source,
    stateStore,
    backend: new NoneApprovalBackend(),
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

function stateFile(deployId: string): string {
  return join(tmp, "deploys", `${deployId}.json`);
}

describe("approval backend selection", () => {
  it("defaults to none and requires chit credentials when chit is selected", () => {
    expect(approvalBackendFromEnv({}).kind).toBe("none");
    expect(approvalBackendFromEnv({ DEPLOY_APPROVAL: "none" }).kind).toBe("none");
    expect(() => approvalBackendFromEnv({ DEPLOY_APPROVAL: "chit" })).toThrow(/CHIT_URL/);
    expect(
      approvalBackendFromEnv({
        DEPLOY_APPROVAL: "chit",
        CHIT_URL: "http://chit.test",
        CHIT_TOKEN: "t",
      }).kind,
    ).toBe("chit");
    expect(() => approvalBackendFromEnv({ DEPLOY_APPROVAL: "magic" })).toThrow(/DEPLOY_APPROVAL/);
  });
});

describe("draftDeploy / awaitDeploy", () => {
  it("none backend: returns pending, executes once on first await_deploy, and is idempotent", async () => {
    const draftId = beginDraft();
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "deploy it" },
      makeDeps(),
    );
    expect(deploy.status).toBe("pending");
    expect(deploy.chit_request_id).toBeUndefined();
    expect(deploy.protected_flow).toBe(false);
    expect(deploy.preview.flows.every((flow) => flow.protected === false)).toBe(true);
    expect(deploy.preview.changed).toBe(true);
    expect(deploy.preview.totals.modified).toBe(1);
    expect(statSync(join(tmp, "deploys")).mode & 0o777).toBe(0o700);
    expect(statSync(stateFile(deploy.deploy_id)).mode & 0o777).toBe(0o600);
    expect(executor.calls).toHaveLength(0);

    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      makeDeps(),
    );
    expect(awaited.status).toBe("executed");
    expect(awaited.executed_at).toBe(new Date(now).toISOString());
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]?.deploy.deploy_id).toBe(deploy.deploy_id);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("executed");

    const again = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      makeDeps(),
    );
    expect(again.status).toBe("executed");
    expect(executor.calls).toHaveLength(1);
  });

  it("refuses a draft with validation hard errors before creating any state", async () => {
    const badFlows: NodeRedNode[] = [
      { id: "tab1", type: "tab", label: "Test Tab" },
      { id: "n1", type: "function", z: "tab1", func: "if (", wires: [[]] },
    ];
    const draftId = beginDraft(badFlows);
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "bad" }, makeDeps()),
      "ERR_JS_SYNTAX",
    );
    expect(error.details?.errors).toBeInstanceOf(Array);
    expect(readdirSync(join(tmp, "deploys"))).toHaveLength(0);
    expect(executor.calls).toHaveLength(0);
  });

  it("refuses a draft carrying the redaction placeholder", async () => {
    const flows = changedFlows().map((node) =>
      node.id === "n2" ? { ...node, url: "https://api.example.com?token=[redacted]" } : node,
    );
    const draftId = beginDraft(flows);
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "placeholder" }, makeDeps()),
      "ERR_SCHEMA_VALIDATION",
    );
    expect(error.details?.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ node_id: "n2", field: "url" })]),
    );
    expect(readdirSync(join(tmp, "deploys"))).toHaveLength(0);
    expect(executor.calls).toHaveLength(0);
  });

  it("refuses draft_deploy when live rev differs from base_rev", async () => {
    const draftId = beginDraft();
    live = { rev: "rev-2", flows: baseFlows() };
    await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "stale" }, makeDeps()),
      "ERR_STALE_REV",
    );
  });

  it("requires the admin tier to remove flows", async () => {
    const draftId = beginDraft([]);
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "remove tab" }, makeDeps()),
      "ERR_TIER_FORBIDDEN",
    );
    expect(error.message).toMatch(/tab1/);
    expect(error.message).toMatch(/admin/);
    expect(error.details).toMatchObject({ flow_ids: ["tab1"], required_tier: "admin" });

    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, callerTier: "admin", note: "remove tab" },
      makeDeps(),
    );
    expect(deploy.status).toBe("pending");
  });

  it("refuses protected flows with ERR_PROTECTED_FLOW when the chit backend is disabled", async () => {
    const draftId = beginDraft();
    const deps = makeDeps({ protectedFlows: () => new Set(["tab1"]) });
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "protected change" }, deps),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({ draft_id: draftId, protected_tabs: ["tab1"], backend: "none" });
    expect(readdirSync(join(tmp, "deploys"))).toHaveLength(0);
    expect(executor.calls).toHaveLength(0);
  });

  it("refuses a config-node change referenced by a protected tab with ERR_PROTECTED_FLOW", async () => {
    live.flows = [
      { id: "tab1", type: "tab", label: "Heating" },
      { id: "cfg1", type: "mqtt-broker", name: "Broker" },
      { id: "n1", type: "mqtt in", z: "tab1", broker: "cfg1", topic: "heat", wires: [[]] },
    ];
    const draftId = beginDraft(
      live.flows.map((node) => (node.id === "cfg1" ? { ...node, name: "Renamed Broker" } : node)),
    );
    const deps = makeDeps({ protectedFlows: () => new Set(["tab1"]) });
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "rename broker" }, deps),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({ protected_tabs: ["tab1"], backend: "none" });
    expect(executor.calls).toHaveLength(0);
  });

  it("fails closed for unset and empty allowlists and deploys with explicit opt-out", async () => {
    const draftId = beginDraft();
    for (const env of [{}, { NODE_RED_PROTECTED_FLOWS: "" }]) {
      const deps = makeDeps({ protectedFlows: () => protectedFlowsFromEnv(env) });
      const error = await expectMcpRejection(
        draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "no allowlist" }, deps),
        "ERR_PROTECTED_FLOW",
      );
      expect(error.details).toMatchObject({ protected_tabs: ["tab1"], backend: "none" });
      expect(executor.calls).toHaveLength(0);
    }

    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "opt out" },
      makeDeps({ protectedFlows: () => protectedFlowsFromEnv({ NODE_RED_PROTECTED_FLOWS: "none" }) }),
    );
    expect(deploy.status).toBe("pending");
    expect(deploy.protected_flow).toBe(false);
  });

  it("fails closed when the allowlist grows while a deploy is pending", async () => {
    const draftId = beginDraft();
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "pending" }, makeDeps());
    const protectedDeps = makeDeps({ protectedFlows: () => new Set(["tab1"]) });
    const error = await expectMcpRejection(
      awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 }, protectedDeps),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({ deploy_id: deploy.deploy_id, protected_tabs: ["tab1"] });
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("failed");
  });

  it("executes an unchanged draft after re-verifying rev and binding hash", async () => {
    const draftId = beginDraft(baseFlows());
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "unchanged" },
      makeDeps(),
    );
    expect(deploy.preview.changed).toBe(false);
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      makeDeps(),
    );
    expect(awaited.status).toBe("executed");
    expect(executor.calls).toHaveLength(1);
  });

  it("fails without executing when live rev advanced since draft_deploy", async () => {
    const draftId = beginDraft();
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "rev advances" },
      makeDeps(),
    );
    live = { rev: "rev-2", flows: baseFlows() };
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      makeDeps(),
    );
    expect(awaited.status).toBe("failed");
    expect(awaited.error).toMatch(/ERR_STALE_REV/);
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("failed");
  });

  it("fails without executing when the draft changed between draft_deploy and await_deploy", async () => {
    const draftId = beginDraft();
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-1", status: "pending" } }
        : { json: { request_id: "req-1", status: "approved" } },
    );
    const deps = makeDeps({ backend });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "patch later" }, deps);
    expect(deploy.status).toBe("pending");
    const draft = draftStore.get(draftId, OWNER);
    draft.flows = changedFlows().map((node) =>
      node.id === "n1" ? { ...node, name: "Patched Start" } : node,
    );
    draft.seq += 1;
    draftStore.save(draft);

    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("failed");
    expect(awaited.error).toMatch(/draft changed since approval/);
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("failed");
  });

  it("denies a secret-field change after draft_deploy even though output redaction is identical", async () => {
    const draftId = beginDraft(
      changedFlows().map((node) => (node.id === "n2" ? { ...node, password: "FIRST-SECRET" } : node)),
    );
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-1", status: "pending" } }
        : { json: { request_id: "req-1", status: "approved" } },
    );
    const deps = makeDeps({ backend });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "secret later" }, deps);
    expect(deploy.status).toBe("pending");
    const draft = draftStore.get(draftId, OWNER);
    draft.flows = draft.flows.map((node) =>
      node.id === "n2" ? { ...node, password: "SECOND-SECRET" } : node,
    );
    draft.seq += 1;
    draftStore.save(draft);

    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("failed");
    expect(awaited.error).toMatch(/draft changed since approval/);
    expect(executor.calls).toHaveLength(0);
  });

  it("names credential keys in the preview and denies a credential change after draft_deploy", async () => {
    const draftId = beginDraft(
      changedFlows().map((node) =>
        node.id === "n1" ? { ...node, credentials: { password: "PREVIEW-CRED-SECRET" } } : node,
      ),
    );
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-1", status: "pending" } }
        : { json: { request_id: "req-1", status: "approved" } },
    );
    const deps = makeDeps({ backend });
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "credential rotation" },
      deps,
    );
    expect(deploy.status).toBe("pending");
    expect(deploy.preview.flows.flatMap((flow) => flow.lines)).toContain(
      "~ n1 (inject) Start: credentials.password",
    );
    expect(JSON.stringify(deploy.preview)).not.toContain("PREVIEW-CRED-SECRET");

    const draft = draftStore.get(draftId, OWNER);
    draft.flows = draft.flows.map((node) =>
      node.id === "n1" ? { ...node, credentials: { password: "LATE-CRED-SECRET" } } : node,
    );
    draft.seq += 1;
    draftStore.save(draft);

    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("failed");
    expect(awaited.error).toMatch(/ERR_APPROVAL_DENIED/);
    expect(executor.calls).toHaveLength(0);
    const persisted = readFileSync(stateFile(deploy.deploy_id), "utf8");
    expect(persisted).not.toContain("LATE-CRED-SECRET");
    expect(persisted).not.toContain("PREVIEW-CRED-SECRET");
  });

  it("posts only the validated draft when it is patched during execution", async () => {
    const draftId = beginDraft(changedFlows());
    let recordedFlows: NodeRedNode[] = [];
    const patchingExecutor: Executor = {
      async execute(context: ExecutorContext): Promise<void> {
        const draft = draftStore.get(context.draft.draft_id, OWNER);
        draft.flows = baseFlows().map((node) => (node.id === "n1" ? { ...node, name: "Late Patch" } : node));
        draft.seq += 1;
        draftStore.save(draft);
        await Promise.resolve();
        recordedFlows = context.draft.flows;
      },
    };
    const deps = makeDeps({ executor: patchingExecutor });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "patch later" }, deps);
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("executed");
    expect(recordedFlows.find((node) => node.id === "n2")?.name).toBe("Changed Out");
    expect(recordedFlows.some((node) => node.name === "Late Patch")).toBe(false);
  });

  it("rejects an out-of-range await_deploy timeout", async () => {
    const draftId = beginDraft();
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "timeout" }, makeDeps());
    await expectMcpRejection(
      awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 601 }, makeDeps()),
      "ERR_SCHEMA_VALIDATION",
    );
    expect(executor.calls).toHaveLength(0);
  });
});

describe("executor results and post-deploy errors", () => {
  it("stores snapshot_id, rev_after and health_watch on the executed record and result", async () => {
    const draftId = beginDraft();
    const resultExecutor = new ResultExecutor();
    resultExecutor.result = {
      snapshot_id: "snap-1",
      rev_after: "rev-2",
      health_watch: { skipped: false, watched_ms: 30 },
    };
    const deps = makeDeps({ executor: resultExecutor });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "executed" }, deps);
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited).toMatchObject({
      status: "executed",
      snapshot_id: "snap-1",
      rev_after: "rev-2",
      health_verified: true,
      health_watch: { skipped: false, watched_ms: 30 },
    });
    const persisted = JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8"));
    expect(persisted).toMatchObject({
      status: "executed",
      snapshot_id: "snap-1",
      rev_after: "rev-2",
      health_verified: true,
      health_watch: { skipped: false, watched_ms: 30 },
    });
    const reloaded = new DeployStateStore({ dir: join(tmp, "deploys") });
    expect(reloaded.get(deploy.deploy_id)?.snapshot_id).toBe("snap-1");
  });

  it("reports a skipped health check at the top level as health_verified: false", async () => {
    const draftId = beginDraft();
    const resultExecutor = new ResultExecutor();
    resultExecutor.result = {
      snapshot_id: "snap-1",
      rev_after: "rev-2",
      health_watch: { skipped: true, reason: "comms not connected (state: idle)" },
    };
    const deps = makeDeps({ executor: resultExecutor });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "executed" }, deps);
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited).toMatchObject({
      status: "executed",
      health_verified: false,
      health_watch: { skipped: true, reason: "comms not connected (state: idle)" },
    });
    const persisted = JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8"));
    expect(persisted.health_verified).toBe(false);
    const reloaded = new DeployStateStore({ dir: join(tmp, "deploys") });
    expect(reloaded.get(deploy.deploy_id)?.health_verified).toBe(false);
  });

  it("propagates ERR_POST_DEPLOY_ERRORS while persisting failed status, snapshot_id and rev_after", async () => {
    const draftId = beginDraft();
    const resultExecutor = new ResultExecutor();
    resultExecutor.error = new McpError("ERR_POST_DEPLOY_ERRORS", "post-deploy errors", {
      snapshot_id: "snap-9",
      rev_after: "rev-2",
      errors: [{ msg: "boom" }],
      rollback: { tool: "rollback", args: { snapshot_id: "snap-9" } },
    });
    const deps = makeDeps({ executor: resultExecutor });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "fails" }, deps);
    const error = await expectMcpRejection(
      awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 }, deps),
      "ERR_POST_DEPLOY_ERRORS",
    );
    expect(error.details).toMatchObject({
      snapshot_id: "snap-9",
      rev_after: "rev-2",
      rollback: { tool: "rollback", args: { snapshot_id: "snap-9" } },
    });
    expect(resultExecutor.calls).toBe(1);
    const persisted = JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8"));
    expect(persisted).toMatchObject({ status: "failed", snapshot_id: "snap-9", rev_after: "rev-2" });
    expect(persisted.error).toMatch(/ERR_POST_DEPLOY_ERRORS/);

    const again = await awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 }, deps);
    expect(again).toMatchObject({ status: "failed", snapshot_id: "snap-9" });
    expect(resultExecutor.calls).toBe(1);
  });
});

describe("chit backend", () => {
  it("requires a protected-flow note flag and passes the flag through when flagged", async () => {
    const draftId = beginDraft();
    const { backend, calls } = chitBackendWith(() => ({
      json: { request_id: "req-p", status: "pending" },
    }));
    const deps = makeDeps({ backend, protectedFlows: () => new Set(["tab1"]) });
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "adjust heating schedule" }, deps),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({ protected_tabs: ["tab1"], backend: "chit" });
    expect(calls).toHaveLength(0);

    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "protected: adjust heating schedule" },
      deps,
    );
    expect(deploy.status).toBe("pending");
    expect(deploy.protected_flow).toBe(true);
    expect(deploy.preview.flows.find((flow) => flow.flow_id === "tab1")?.protected).toBe(true);
    expect(calls).toHaveLength(1);
    const persisted = JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8"));
    expect(persisted.protected_flow).toBe(true);
  });
  it("fails closed when the allowlist grows during a pending Chit approval", async () => {
    const draftId = beginDraft();
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-1", status: "pending" } }
        : { json: { request_id: "req-1", status: "approved" } },
    );
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "routine" },
      makeDeps({ backend }),
    );
    expect(deploy.protected_flow).toBe(false);
    const error = await expectMcpRejection(
      awaitDeploy(
        { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
        makeDeps({ backend, protectedFlows: () => new Set(["tab1"]) }),
      ),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({
      deploy_id: deploy.deploy_id,
      protected_tabs: ["tab1"],
      backend: "chit",
    });
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("failed");
  });

  it("refuses a pending deploy when the allowlist grows to cover another tab", async () => {
    const flows: NodeRedNode[] = [
      { id: "tab1", type: "tab", label: "Heating" },
      { id: "tab2", type: "tab", label: "Hot Water" },
      { id: "n1", type: "inject", z: "tab1", name: "Start", wires: [["n2"]] },
      { id: "n2", type: "debug", z: "tab1", name: "Out", wires: [[]] },
      { id: "n3", type: "debug", z: "tab2", name: "Out 2", wires: [[]] },
    ];
    live = { rev: BASE_REV, flows };
    const draftId = beginDraft(
      flows.map((node) =>
        node.id === "n2"
          ? { ...node, name: "Changed Out" }
          : node.id === "n3"
            ? { ...node, name: "Changed Out 2" }
            : node,
      ),
    );
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-1", status: "pending" } }
        : { json: { request_id: "req-1", status: "approved" } },
    );
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "protected: adjust heating" },
      makeDeps({ backend, protectedFlows: () => new Set(["tab1"]) }),
    );
    expect(deploy.protected_flow).toBe(true);
    const error = await expectMcpRejection(
      awaitDeploy(
        { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
        makeDeps({ backend, protectedFlows: () => new Set(["tab1", "tab2"]) }),
      ),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({
      deploy_id: deploy.deploy_id,
      protected_tabs: ["tab2"],
      backend: "chit",
    });
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("failed");
  });

  it("reports the node's protected flag in the preview without an allowlist entry", async () => {
    const protectedFlows = baseFlows().map((node) =>
      node.id === "tab1" ? { ...node, protected: true } : node,
    );
    live = { rev: BASE_REV, flows: protectedFlows };
    const draftId = beginDraft(
      protectedFlows.map((node) => (node.id === "n2" ? { ...node, name: "Changed Out" } : node)),
    );
    const { backend } = chitBackendWith(() => ({
      json: { request_id: "req-p", status: "pending" },
    }));
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "protected: preview flag" },
      makeDeps({ backend }),
    );
    expect(deploy.preview.flows.find((flow) => flow.flow_id === "tab1")?.protected).toBe(true);
  });

  it("sends the caller, diff summary, affected tabs and protected flag to chit", async () => {
    const draftId = beginDraft();
    const { backend, calls } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-ctx", status: "pending" } }
        : { json: { request_id: "req-ctx", status: "pending" } },
    );
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "protected: adjust heating" },
      makeDeps({ backend, protectedFlows: () => new Set(["tab1"]) }),
    );
    expect(deploy.protected_flow).toBe(true);
    expect(calls[0]?.body).toMatchObject({
      caller: OWNER,
      affected_tabs: ["Test Tab"],
      protected: true,
    });
    expect(String(calls[0]?.body.diff_summary)).toContain("1 modified");
    expect(String(calls[0]?.body.diff_summary)).toContain("Test Tab");
  });

  it("refuses an approval reply bound to a different hash and never executes", async () => {
    const draftId = beginDraft();
    const otherHash = "f".repeat(64);
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-mismatch", status: "pending" } }
        : { json: { request_id: "req-mismatch", status: "approved", binding_hash: otherHash } },
    );
    const deps = makeDeps({ backend });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "chit deploy" }, deps);
    const error = await expectMcpRejection(
      awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 }, deps),
      "ERR_APPROVAL_DENIED",
    );
    expect(error.details).toMatchObject({
      chit_request_id: "req-mismatch",
      received_binding_hash: otherHash,
    });
    expect(String(error.details?.expected_binding_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(error.details?.expected_binding_hash).not.toBe(otherHash);
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("pending");
  });

  it("refuses a request-action reply bound to a different hash before creating state", async () => {
    const draftId = beginDraft();
    const otherHash = "e".repeat(64);
    const { backend } = chitBackendWith(() => ({
      json: { request_id: "req-create", status: "pending", binding_hash: otherHash },
    }));
    const deps = makeDeps({ backend });
    const error = await expectMcpRejection(
      draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "chit deploy" }, deps),
      "ERR_APPROVAL_DENIED",
    );
    expect(error.details).toMatchObject({
      chit_request_id: "req-create",
      received_binding_hash: otherHash,
    });
    expect(readdirSync(join(tmp, "deploys")).filter((name) => name.endsWith(".json"))).toEqual([]);
    expect(executor.calls).toHaveLength(0);
  });

  it("binds the hash and returns pending at the 25s timeout boundary", async () => {
    const draftId = beginDraft();
    const { backend, calls } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-1", status: "pending" } }
        : { json: { request_id: "req-1", status: "pending" } },
    );
    const deps = makeDeps({ backend });
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "chit deploy" }, deps);
    expect(deploy.status).toBe("pending");
    expect(deploy.chit_request_id).toBe("req-1");
    expect(calls[0]?.body.binding_hash).toBe(
      approvalBindingHash({
        diff: computeDraftDiff(live.flows, changedFlows(), BASE_REV, { redact: false }),
        credential_digest: credentialChangeDigest(live.flows, changedFlows()),
        base_rev: BASE_REV,
        deployment_type: "nodes",
      }),
    );

    const start = now;
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    const elapsed = now - start;
    expect(awaited.status).toBe("pending");
    expect(awaited.chit_request_id).toBe("req-1");
    expect(elapsed).toBeGreaterThanOrEqual(24_000);
    expect(elapsed).toBeLessThanOrEqual(26_000);
    expect(executor.calls).toHaveLength(0);
    expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe("pending");
    expect(calls.some((call) => call.method === "GET" && call.url.endsWith("/actions/req-1"))).toBe(true);
  });

  it.each(["denied", "expired"] as const)(
    "maps chit %s to ERR_APPROVAL_DENIED, never executes, and does not retry",
    async (terminal) => {
      const draftId = beginDraft();
      const { backend, calls } = chitBackendWith((call) =>
        call.method === "POST"
          ? { json: { request_id: "req-1", status: "pending" } }
          : { json: { request_id: "req-1", status: terminal, reason: "not approved" } },
      );
      const deps = makeDeps({ backend });
      const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "chit deploy" }, deps);
      const error = await expectMcpRejection(
        awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 }, deps),
        "ERR_APPROVAL_DENIED",
      );
      expect(error.details).toMatchObject({
        deploy_id: deploy.deploy_id,
        status: terminal,
        chit_request_id: "req-1",
        reason: "not approved",
      });
      expect(executor.calls).toHaveLength(0);
      expect(JSON.parse(readFileSync(stateFile(deploy.deploy_id), "utf8")).status).toBe(terminal);
      const pollsAfterFirst = calls.filter((call) => call.method === "GET").length;
      expect(pollsAfterFirst).toBe(1);

      await expectMcpRejection(
        awaitDeploy({ deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 }, deps),
        "ERR_APPROVAL_DENIED",
      );
      expect(calls.filter((call) => call.method === "GET")).toHaveLength(pollsAfterFirst);
      expect(executor.calls).toHaveLength(0);
    },
  );

  it("refuses to settle or execute a chit pending deploy when reloaded with the none backend", async () => {
    const draftId = beginDraft();
    const { backend: chitBackend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-d", status: "pending" } }
        : { json: { request_id: "req-d", status: "approved" } },
    );
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "downgrade" },
      makeDeps({ backend: chitBackend }),
    );
    const recoveredStore = new DeployStateStore({ dir: join(tmp, "deploys") });
    const recoveredExecutor = new StubExecutor();
    const error = await expectMcpRejection(
      awaitDeploy(
        { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
        makeDeps({
          backend: new NoneApprovalBackend(),
          stateStore: recoveredStore,
          executor: recoveredExecutor,
        }),
      ),
      "ERR_APPROVAL_DENIED",
    );
    expect(error.message).toMatch(/created with chit approval backend/);
    expect(error.details).toMatchObject({
      created_backend: "chit",
      current_backend: "none",
      reason: "deploy was created with chit approval backend",
    });
    expect(recoveredExecutor.calls).toHaveLength(0);
    expect(recoveredStore.get(deploy.deploy_id)?.status).toBe("pending");
  });

  it("recovers a persisted pending deploy after a restart and executes on approval", async () => {
    const draftId = beginDraft();
    const { backend } = chitBackendWith((call) =>
      call.method === "POST"
        ? { json: { request_id: "req-9", status: "pending" } }
        : { json: { request_id: "req-9", status: "approved" } },
    );
    const deploy = await draftDeploy(
      { draft_id: draftId, ownerClient: OWNER, note: "restart" },
      makeDeps({ backend }),
    );
    expect(deploy.status).toBe("pending");

    const recoveredStore = new DeployStateStore({ dir: join(tmp, "deploys") });
    const recoveredExecutor = new StubExecutor();
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      makeDeps({ backend, stateStore: recoveredStore, executor: recoveredExecutor }),
    );
    expect(awaited.status).toBe("executed");
    expect(awaited.chit_request_id).toBe("req-9");
    expect(recoveredExecutor.calls).toHaveLength(1);
    expect(recoveredStore.get(deploy.deploy_id)?.status).toBe("executed");
  });
});

describe("legacy deployment types", () => {
  it("keeps a persisted deploy record whose deployment_type is the removed reload", async () => {
    const deploy = await draftDeploy(
      { draft_id: beginDraft(), ownerClient: OWNER, note: "legacy" },
      makeDeps(),
    );
    const path = stateFile(deploy.deploy_id);
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    record.deployment_type = "reload";
    writeFileSync(path, JSON.stringify(record));

    const reloadedStore = new DeployStateStore({ dir: join(tmp, "deploys") });
    expect(reloadedStore.get(deploy.deploy_id)?.deployment_type as string).toBe("reload");
    expect(readdirSync(join(tmp, "deploys"))).toContain(`${deploy.deploy_id}.json`);
  });

  it("rejects reload from a direct draftDeploy caller with ERR_SCHEMA_VALIDATION", async () => {
    await expectMcpRejection(
      draftDeploy(
        {
          draft_id: beginDraft(),
          ownerClient: OWNER,
          deployment_type: "reload" as unknown as DeploymentType,
          note: "reload",
        },
        makeDeps(),
      ),
      "ERR_SCHEMA_VALIDATION",
    );
    expect(readdirSync(join(tmp, "deploys")).filter((name) => name.endsWith(".json"))).toHaveLength(0);
  });
});

describe("palette schema validation", () => {
  const schemaFor = (
    types: Record<
      string,
      {
        defaults?: Record<string, { required?: boolean }>;
        category?: string;
        credentials?: string[];
        inputs?: number;
        outputs?: number;
      }
    >,
  ): DeployDeps["schemas"] => ({ get: async (type: string) => types[type] });
  const injectRequired = { defaults: { topic: { required: true } }, credentials: [], inputs: 0, outputs: 1 };
  const injectSchema = { defaults: {}, credentials: [], inputs: 0, outputs: 1 };
  const debugSchema = { defaults: {}, credentials: [], inputs: 1, outputs: 0 };

  it("refuses draft_deploy when palette schemas cannot be loaded", async () => {
    const error = await expectMcpRejection(
      draftDeploy(
        { draft_id: beginDraft(), ownerClient: OWNER, note: "no palette" },
        makeDeps({
          schemas: {
            get: async () => {
              throw new Error("palette endpoint unreachable");
            },
          },
        }),
      ),
      "ERR_SCHEMA_VALIDATION",
    );
    expect(error.message).toMatch(/palette schemas could not be loaded/);
    expect(error.message).toMatch(/palette endpoint unreachable/);
    expect(executor.calls).toHaveLength(0);
  });

  it("deploys a draft that carries a third-party global config node", async () => {
    const flows = [...changedFlows(), { id: "ui1", type: "ui_base", name: "UI Base" }];
    live = { rev: BASE_REV, flows };
    const deps = makeDeps({
      schemas: schemaFor({
        inject: injectSchema,
        debug: debugSchema,
        ui_base: { category: "config", defaults: {}, credentials: [], inputs: 0, outputs: 0 },
      }),
    });
    const deploy = await draftDeploy(
      { draft_id: beginDraft(flows), ownerClient: OWNER, note: "config node" },
      deps,
    );
    expect(deploy.status).toBe("pending");
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("executed");
  });

  const beginDraftChangedStart = (): string =>
    beginDraft(changedFlows().map((node) => (node.id === "n1" ? { ...node, name: "Renamed start" } : node)));

  it("blocks draft_deploy when a required field is missing", async () => {
    const error = await expectMcpRejection(
      draftDeploy(
        { draft_id: beginDraftChangedStart(), ownerClient: OWNER, note: "missing field" },
        makeDeps({ schemas: schemaFor({ inject: injectRequired, debug: debugSchema }) }),
      ),
      "ERR_SCHEMA_VALIDATION",
    );
    expect(error.details?.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/topic/) })]),
    );
    expect(executor.calls).toHaveLength(0);
  });

  it("deploys when a required field is missing on an untouched live node", async () => {
    const deps = makeDeps({ schemas: schemaFor({ inject: injectRequired, debug: debugSchema }) });
    const deploy = await draftDeploy(
      { draft_id: beginDraft(), ownerClient: OWNER, note: "pre-existing gap" },
      deps,
    );
    expect(deploy.status).toBe("pending");
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("executed");
  });

  it("re-validates with schemas at await_deploy", async () => {
    const flows = [...baseFlows().map((node) => (node.id === "n1" ? { ...node, topic: "start" } : node))];
    live = { rev: BASE_REV, flows };
    const deps = makeDeps({ schemas: schemaFor({ inject: injectRequired, debug: debugSchema }) });
    const draftId = beginDraft(flows);
    const deploy = await draftDeploy({ draft_id: draftId, ownerClient: OWNER, note: "valid" }, deps);
    const draft = draftStore.get(draftId, OWNER);
    draft.flows = draft.flows.map((node) => {
      if (node.id !== "n1") return node;
      const rest = { ...node };
      delete rest.topic;
      return rest;
    });
    draft.seq += 1;
    draftStore.save(draft);
    const awaited = await awaitDeploy(
      { deploy_id: deploy.deploy_id, ownerClient: OWNER, timeout_s: 25 },
      deps,
    );
    expect(awaited.status).toBe("failed");
    expect(awaited.error).toMatch(/failed re-validation before execution/);
    expect(awaited.error).toMatch(/topic/);
    expect(executor.calls).toHaveLength(0);
  });
});
