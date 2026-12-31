import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommsRingBuffer } from "../../src/comms/buffer.js";
import type { CommsState } from "../../src/comms/client.js";
import { NodeRedDeployExecutor, type DeployExecutorClient } from "../../src/deploy/executor.js";
import type { AutoRollbackPolicyConfig } from "../../src/deploy/policy.js";
import { NoneApprovalBackend, type ApprovalBackend, type ApprovalTicket } from "../../src/deploy/state.js";
import type { DeployHealthWatch, DeployState } from "../../src/deploy/state.js";
import type { Draft } from "../../src/draft/types.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode, PostFlowsRequest, RuntimeStateResponse } from "../../src/nodered/types.js";
import { SnapshotStore } from "../../src/snapshots/store.js";
import type { CommsClientLike } from "../../src/tools/comms.js";

const OWNER = "deployer";
const BASE_REV = "rev-1";
const NEXT_REV = "rev-2";

function baseFlows(): NodeRedNode[] {
  return [
    { id: "tab1", type: "tab", label: "Test Tab" },
    { id: "n1", type: "inject", z: "tab1", name: "Start", wires: [["n2"]] },
    { id: "n2", type: "debug", z: "tab1", name: "Out", wires: [[]] },
  ];
}

function changedFlows(): NodeRedNode[] {
  return [
    ...baseFlows().map((node) => (node.id === "n2" ? { ...node, name: "Changed Out" } : node)),
    {
      id: "n3",
      type: "function",
      z: "tab1",
      name: "Fns",
      func: "return msg;",
      outputs: 1,
      wires: [[]],
    },
  ];
}

function initSnapshotRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "executor-snap-"));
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
  return dir;
}

class FakeComms implements CommsClientLike {
  readonly buffer = new CommsRingBuffer();
  state: CommsState = "connected";
  connectResult = true;
  startCalls = 0;

  start(): void {
    this.startCalls += 1;
    if (this.state === "idle") this.state = "connected";
  }

  stop(): void {
    this.state = "stopped";
  }

  async waitForConnected(): Promise<boolean> {
    return this.connectResult && this.state === "connected";
  }
}

interface MockState {
  live: { rev: string; flows: NodeRedNode[] };
  postError?: unknown;
  runtimeError?: unknown;
  postCalls: number;
  runtimeCalls: number;
  postArgs?: PostFlowsRequest;
  snapshotsAtPost?: number;
  onPostSuccess?: () => void;
}

function makeMockClient(state: MockState, store: SnapshotStore | undefined): DeployExecutorClient {
  return {
    async getFlows() {
      return { rev: state.live.rev, flows: state.live.flows };
    },
    async postFlows(input) {
      state.postCalls += 1;
      state.postArgs = input;
      state.snapshotsAtPost = store?.listSnapshots(100).length;
      if (state.postError !== undefined) throw state.postError;
      state.live = { rev: NEXT_REV, flows: input.flows };
      state.onPostSuccess?.();
      return { rev: NEXT_REV };
    },
    async getRuntimeState(): Promise<RuntimeStateResponse> {
      state.runtimeCalls += 1;
      // One-shot: the deploy's own verification fails; a later restore verification succeeds.
      if (state.runtimeError !== undefined) {
        const error = state.runtimeError;
        state.runtimeError = undefined;
        throw error;
      }
      return { state: "start" };
    },
  };
}

function makeDeploy(overrides: Partial<DeployState> = {}): DeployState {
  return {
    deploy_id: "deploy-1",
    status: "pending",
    owner: OWNER,
    draft_id: "draft-1",
    base_rev: BASE_REV,
    deployment_type: "nodes",
    note: "deploy it",
    binding_hash: "hash-1",
    backend: "none",
    chit_request_id: "req-9",
    protected_flow: false,
    protected_tabs: [],
    preview: {
      base_rev: BASE_REV,
      changed: true,
      totals: { added: 1, modified: 1, removed: 0 },
      flows: [],
    },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeDraft(flows: NodeRedNode[] = changedFlows()): Draft {
  return {
    draft_id: "draft-1",
    owner: { client: OWNER, tier: "deploy" },
    base_rev: BASE_REV,
    created_at: "2026-01-01T00:00:00.000Z",
    expires_at: "2026-01-01T01:00:00.000Z",
    flows,
    seq: 1,
    ops: [],
    refs: {},
  };
}

async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<McpError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(McpError);
    const mcpError = error as McpError;
    expect(mcpError.code).toBe(code);
    return mcpError;
  }
  throw new Error(`expected rejection with ${code}`);
}

let repoPath: string;
let store: SnapshotStore;
let savedProtectedEnv: string | undefined;

beforeEach(() => {
  savedProtectedEnv = process.env.NODE_RED_PROTECTED_FLOWS;
  process.env.NODE_RED_PROTECTED_FLOWS = "none";
  repoPath = initSnapshotRepo();
  store = new SnapshotStore({ repoPath });
});

afterEach(() => {
  if (savedProtectedEnv === undefined) delete process.env.NODE_RED_PROTECTED_FLOWS;
  else process.env.NODE_RED_PROTECTED_FLOWS = savedProtectedEnv;
  rmSync(repoPath, { recursive: true, force: true });
});

describe("NodeRedDeployExecutor", () => {
  it("commits the pre-deploy snapshot before POST and returns rev_after + health watch", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    let now = 0;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      healthWatchMs: 30,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    const result = await executor.execute({ deploy: makeDeploy(), draft: makeDraft() });
    expect(state.snapshotsAtPost).toBe(1);
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(1);
    expect(state.postArgs?.flows).toEqual(changedFlows());
    expect(state.postArgs?.rev).toBe(BASE_REV);
    expect(state.postArgs?.deploymentType).toBe("nodes");
    expect(result.rev_after).toBe(NEXT_REV);
    expect(result.snapshot_id).toMatch(/^snap-/);
    expect(result.health_watch).toEqual({ skipped: false, watched_ms: 30 });

    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(1);
    const id = snapshots[0]?.id ?? "";
    const read = store.readSnapshot(id);
    expect(read.flows).toEqual(baseFlows());
    expect(read.metadata).toMatchObject({
      caller: OWNER,
      tier: "deploy",
      note: "deploy it",
      diff_summary: "1 added, 1 modified, 0 removed",
      deployment_type: "nodes",
      rev_before: BASE_REV,
      chit_request_id: "req-9",
    });
    expect(read.metadata.rev_after).toBeUndefined();
  });

  it("strips credential values from the committed pre-deploy snapshot", async () => {
    const cfgNode: NodeRedNode = {
      id: "cfg1",
      type: "mqtt-broker",
      name: "Broker",
      credentials: { password: "top-secret" },
    };
    const state: MockState = {
      live: { rev: BASE_REV, flows: [...baseFlows(), cfgNode] },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      healthWatchMs: 0,
    });

    const result = await executor.execute({
      deploy: makeDeploy(),
      draft: makeDraft([...changedFlows(), cfgNode]),
    });
    expect(comms.startCalls).toBe(0);
    expect(result.health_watch).toEqual({ skipped: true, reason: "health watch disabled" });
    const snapshots = store.listSnapshots();
    expect(snapshots).toHaveLength(1);
    const read = store.readSnapshot(snapshots[0]?.id ?? "");
    expect(read.raw).not.toContain("top-secret");
    expect(read.raw).not.toContain("credentials");
    expect(JSON.stringify(read.flows)).not.toContain("top-secret");
    const committedCfg = read.flows.find((node) => node.id === "cfg1");
    expect(committedCfg).toMatchObject({ type: "mqtt-broker", name: "Broker" });
    expect(committedCfg).not.toHaveProperty("credentials");
  });

  it("rejects ERR_STALE_REV before any snapshot or POST when live rev differs", async () => {
    const state: MockState = {
      live: { rev: "rev-other", flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_STALE_REV",
    );
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      base_rev: BASE_REV,
      live_rev: "rev-other",
    });
    expect(store.listSnapshots()).toHaveLength(0);
    expect(state.postCalls).toBe(0);
    expect(state.runtimeCalls).toBe(0);
  });

  it("aborts before POST when the snapshot commit fails", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const failingStore = {
      commitSnapshot: () => {
        throw new Error("snapshot commit failed");
      },
    } as unknown as SnapshotStore;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, undefined),
      snapshotStore: () => failingStore,
      healthWatchMs: 0,
    });

    await expect(executor.execute({ deploy: makeDeploy(), draft: makeDraft() })).rejects.toThrow(
      "snapshot commit failed",
    );
    expect(state.postCalls).toBe(0);
  });

  it("does not retry a 409/ERR_STALE_REV from postFlows and reports the snapshot id", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postError: new McpError("ERR_STALE_REV", "POST /flows returned 409", { status: 409 }),
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_STALE_REV",
    );
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
    expect(error.details?.snapshot_id).toBe(store.listSnapshots()[0]?.id);
    expect(error.details?.status).toBe(409);
  });

  it("throws ERR_POST_DEPLOY_ERRORS with a rollback offer when runtime verification fails", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      runtimeError: new Error("GET /flows/state failed"),
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    const snapshotId = store.listSnapshots()[0]?.id;
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      snapshot_id: snapshotId,
      rev_before: BASE_REV,
      rev_after: NEXT_REV,
      rollback: { tool: "rollback", args: { snapshot_id: snapshotId } },
    });
  });

  it("trips ERR_POST_DEPLOY_ERRORS on an injected error burst for touched nodes, ignoring baseline and non-error events", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    comms.buffer.push("debug", "debug/n2", { id: "n2", level: 50, msg: "pre-existing error" }, 1);
    let now = 0;
    let slept = 0;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      healthWatchMs: 100,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        slept += 1;
        if (slept === 1) {
          comms.buffer.push("debug", "debug/n2", { level: 40, msg: "boom" }, now);
          comms.buffer.push("status", "status/n3", { text: "deployment failed" }, now);
        }
      },
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    const snapshotId = store.listSnapshots()[0]?.id;
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      snapshot_id: snapshotId,
      rev_before: BASE_REV,
      rev_after: NEXT_REV,
      rollback: { tool: "rollback", args: { snapshot_id: snapshotId } },
    });
    const payloads = error.details?.errors as Array<{ topic: string }>;
    expect(payloads).toHaveLength(2);
    expect(payloads.map((event) => event.topic).sort()).toEqual(["debug/n2", "status/n3"]);
    expect(slept).toBe(1);
  });

  it("trips at ring-buffer capacity by using a sequence cursor instead of buffer length", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    for (let i = 0; i < 500; i++) {
      comms.buffer.push("debug", "debug/n2", { id: "n2", level: 50, msg: `old error ${i}` }, i);
    }
    expect(comms.buffer.stats().categories.debug.entries).toBe(500);
    let now = 0;
    let pushed = false;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      healthWatchMs: 100,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        if (!pushed) {
          pushed = true;
          comms.buffer.push("debug", "debug/n2", { id: "n2", level: 40, msg: "new error" }, now);
        }
      },
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    const payloads = error.details?.errors as Array<{ data: { msg: string } }>;
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.data.msg).toBe("new error");
    expect(comms.buffer.stats().categories.debug.entries).toBe(500);
  });

  it("trips on an error emitted during postFlows before the watch loop starts", async () => {
    const comms = new FakeComms();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
      onPostSuccess: () => {
        comms.buffer.push("debug", "debug/n2", { id: "n2", level: 40, msg: "during post" }, 1);
      },
    };
    let now = 0;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      healthWatchMs: 100,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    const payloads = error.details?.errors as Array<{ data: { msg: string } }>;
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.data.msg).toBe("during post");
    expect(now).toBe(0);
  });

  it("ignores errors on untouched nodes and non-error debug/status events on touched nodes", async () => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    let now = 0;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      healthWatchMs: 30,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        comms.buffer.push("debug", "debug/n9", { id: "n9", level: 50, msg: "error" }, now);
        comms.buffer.push("status", "status/n9", { text: "failed" }, now);
        comms.buffer.push("debug", "debug/n2", { id: "n2", level: 20, msg: "all good" }, now);
        comms.buffer.push("status", "status/n2", { text: "ok" }, now);
        comms.buffer.push("debug", "debug/n3", { id: "n3", level: 30, msg: "starting" }, now);
      },
    });

    const result = await executor.execute({ deploy: makeDeploy(), draft: makeDraft() });
    expect(result.rev_after).toBe(NEXT_REV);
    expect(result.health_watch).toEqual({ skipped: false, watched_ms: 30 });
  });

  it.each([
    [
      "comms provider throws",
      () => {
        throw new Error("NODERED_TOKEN missing");
      },
    ],
    [
      "comms never connects",
      () => {
        const comms = new FakeComms();
        comms.state = "connecting";
        comms.connectResult = false;
        return comms;
      },
    ],
    [
      "comms auth_failed",
      () => {
        const comms = new FakeComms();
        comms.state = "auth_failed";
        return comms;
      },
    ],
  ])("does not fail an applied deploy when %s", async (_label, makeComms) => {
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms: makeComms as () => CommsClientLike,
      healthWatchMs: 30,
      healthPollIntervalMs: 10,
      now: () => 0,
      sleep: async () => {},
    });

    const result = await executor.execute({ deploy: makeDeploy(), draft: makeDraft() });
    expect(state.postCalls).toBe(1);
    expect(store.listSnapshots()).toHaveLength(1);
    expect(result.rev_after).toBe(NEXT_REV);
    const watch = result.health_watch as DeployHealthWatch;
    expect(watch.skipped).toBe(true);
    expect(typeof watch.reason).toBe("string");
  });
});

class AutoRollbackNoopBackend implements ApprovalBackend {
  readonly kind = "none" as const;

  async requestApproval(): Promise<ApprovalTicket> {
    return { status: "approved" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: "approved" };
  }
}

describe("NodeRedDeployExecutor auto-rollback wiring (issue #75)", () => {
  /** Commits a real deploy-kind snapshot so auto mode can restore it. */
  function commitDeploySnapshot(): string {
    return store.commitSnapshot({
      flows: baseFlows(),
      metadata: {
        caller: OWNER,
        tier: "deploy",
        note: "deploy 1",
        diff_summary: "0 added, 0 modified, 0 removed",
        deployment_type: "nodes",
        rev_before: BASE_REV,
        snapshot_kind: "deploy",
      },
    }).id;
  }

  it("propose (default) keeps the runtime-failure error and the rollback offer unchanged", async () => {
    commitDeploySnapshot();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      runtimeError: new Error("GET /flows/state failed"),
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      backend: new NoneApprovalBackend(),
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    const snapshotId = store.listSnapshots()[0]?.id;
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      snapshot_id: snapshotId,
      rev_before: BASE_REV,
      rev_after: NEXT_REV,
      rollback: { tool: "rollback", args: { snapshot_id: snapshotId } },
    });
    expect(error.details?.auto_rollback).toBeUndefined();
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(1);
  });

  it("auto + tripped executes rollbackFlows snapshot-first before the error propagates", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      runtimeError: new Error("GET /flows/state failed"),
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      backend: new AutoRollbackNoopBackend(),
      autoRollback: { mode: "auto", threshold: 1 } as AutoRollbackPolicyConfig,
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    // The deploy's own pre-deploy snapshot (invariant 4); offer and auto_rollback point at it.
    const deploySnapshotId = error.details?.snapshot_id as string;
    expect(store.readSnapshot(deploySnapshotId).metadata).toMatchObject({
      note: "deploy it",
      rev_before: BASE_REV,
    });
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      snapshot_id: deploySnapshotId,
      rev_before: BASE_REV,
      rev_after: NEXT_REV,
      rollback: { tool: "rollback", args: { snapshot_id: deploySnapshotId } },
    });
    const restored = error.details?.auto_rollback as { restored_snapshot_id: string; snapshot_id: string };
    expect(restored.restored_snapshot_id).toBe(deploySnapshotId);
    expect(deploySnapshotId).not.toBe(targetId);
    expect(restored.snapshot_id).not.toBe(deploySnapshotId);
    expect(state.postCalls).toBe(2);
    expect(state.runtimeCalls).toBe(2);
    expect(state.postArgs?.deploymentType).toBe("flows");
    expect(state.postArgs?.flows).toEqual(baseFlows());
  });

  it("auto stays quiet below the threshold and never executes", async () => {
    commitDeploySnapshot();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      runtimeError: new Error("GET /flows/state failed"),
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      backend: new AutoRollbackNoopBackend(),
      autoRollback: { mode: "auto", threshold: 2 } as AutoRollbackPolicyConfig,
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    expect(error.details?.auto_rollback).toBeUndefined();
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(1);
  });

  it("off never rolls back even when the threshold trips", async () => {
    commitDeploySnapshot();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      runtimeError: new Error("GET /flows/state failed"),
      postCalls: 0,
      runtimeCalls: 0,
    };
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      backend: new AutoRollbackNoopBackend(),
      autoRollback: { mode: "off", threshold: 1 } as AutoRollbackPolicyConfig,
      healthWatchMs: 0,
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    expect(error.details?.auto_rollback).toBeUndefined();
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(1);
  });

  it("auto + tripped on the health-watch spike executes rollbackFlows snapshot-first", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    let now = 0;
    let slept = 0;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      backend: new AutoRollbackNoopBackend(),
      autoRollback: { mode: "auto", threshold: 1 } as AutoRollbackPolicyConfig,
      healthWatchMs: 100,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        slept += 1;
        if (slept === 1) {
          comms.buffer.push("debug", "debug/n2", { level: 40, msg: "boom" }, now);
        }
      },
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    // The deploy's own pre-deploy snapshot (invariant 4); offer and auto_rollback point at it.
    const deploySnapshotId = error.details?.snapshot_id as string;
    expect(store.readSnapshot(deploySnapshotId).metadata).toMatchObject({
      note: "deploy it",
      rev_before: BASE_REV,
    });
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      snapshot_id: deploySnapshotId,
      rev_before: BASE_REV,
      rev_after: NEXT_REV,
      rollback: { tool: "rollback", args: { snapshot_id: deploySnapshotId } },
    });
    const restored = error.details?.auto_rollback as { restored_snapshot_id: string; snapshot_id: string };
    expect(restored.restored_snapshot_id).toBe(deploySnapshotId);
    expect(deploySnapshotId).not.toBe(targetId);
    expect(restored.snapshot_id).not.toBe(deploySnapshotId);
    expect(state.postCalls).toBe(2);
    expect(state.postArgs?.deploymentType).toBe("flows");
    expect(state.postArgs?.flows).toEqual(baseFlows());
  });

  it("propose keeps the health-watch spike error and the rollback offer unchanged", async () => {
    commitDeploySnapshot();
    const state: MockState = {
      live: { rev: BASE_REV, flows: baseFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();
    let now = 0;
    let slept = 0;
    const executor = new NodeRedDeployExecutor({
      client: makeMockClient(state, store),
      snapshotStore: store,
      comms,
      backend: new NoneApprovalBackend(),
      healthWatchMs: 100,
      healthPollIntervalMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        slept += 1;
        if (slept === 1) {
          comms.buffer.push("debug", "debug/n2", { level: 40, msg: "boom" }, now);
        }
      },
    });

    const error = await rejectsWithCode(
      executor.execute({ deploy: makeDeploy(), draft: makeDraft() }),
      "ERR_POST_DEPLOY_ERRORS",
    );
    const snapshotId = store.listSnapshots()[0]?.id;
    expect(error.details).toMatchObject({
      deploy_id: "deploy-1",
      snapshot_id: snapshotId,
      rev_before: BASE_REV,
      rev_after: NEXT_REV,
      rollback: { tool: "rollback", args: { snapshot_id: snapshotId } },
    });
    expect(error.details?.auto_rollback).toBeUndefined();
    expect(state.postCalls).toBe(1);
  });
});
