import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  autoRollbackPolicyFromEnv,
  DEFAULT_AUTO_ROLLBACK_MODE,
  DEFAULT_AUTO_ROLLBACK_THRESHOLD,
  evaluateAutoRollback,
  type AutoRollbackDecision,
  type AutoRollbackPolicyConfig,
  type AutoRollbackRequest,
} from "../../src/deploy/policy.js";
import { PendingApprovalStore } from "../../src/deploy/approvals.js";
import { type RollbackOptions, type RollbackResult } from "../../src/deploy/rollback.js";
import { NoneApprovalBackend, type ApprovalBackend, type ApprovalTicket } from "../../src/deploy/state.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode, PostFlowsRequest, RuntimeStateResponse } from "../../src/nodered/types.js";
import { SnapshotStore } from "../../src/snapshots/store.js";

const CALLER = "deployer";

function config(
  mode: AutoRollbackPolicyConfig["mode"],
  threshold: number = DEFAULT_AUTO_ROLLBACK_THRESHOLD,
): AutoRollbackPolicyConfig {
  return { mode, threshold };
}

function baseFlows(): NodeRedNode[] {
  return [
    { id: "tab1", type: "tab", label: "Test Tab" },
    { id: "inj1", type: "inject", z: "tab1", name: "Start", wires: [["n2"]] },
    { id: "n2", type: "debug", z: "tab1", name: "Out", wires: [[]] },
    { id: "cfg1", type: "mqtt-broker", name: "Broker", broker: "127.0.0.1" },
  ];
}

function liveFlows(): NodeRedNode[] {
  return [
    { id: "tab1", type: "tab", label: "Test Tab" },
    { id: "inj1", type: "inject", z: "tab1", name: "Start", wires: [["n2"]] },
    { id: "n2", type: "debug", z: "tab1", name: "Changed Out", wires: [[]] },
    {
      id: "cfg1",
      type: "mqtt-broker",
      name: "Broker",
      broker: "127.0.0.1",
      credentials: { password: "secret" },
    },
    { id: "n3", type: "comment", z: "tab1", name: "Added later" },
  ];
}

function initSnapshotRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "policy-snap-"));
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

interface MockState {
  live: { rev: string; flows: NodeRedNode[] };
  revs?: string[];
  postError?: unknown;
  postCalls: number;
  runtimeCalls: number;
  runtimeError?: unknown;
  postArgs?: PostFlowsRequest;
  snapshotIdsAtPost?: string[];
}

function makeMockClient(
  state: MockState,
  store: SnapshotStore,
): import("../../src/deploy/executor.js").DeployExecutorClient {
  return {
    async getFlows() {
      const next = state.revs?.shift();
      if (next !== undefined) state.live = { ...state.live, rev: next };
      return { rev: state.live.rev, flows: state.live.flows };
    },
    async postFlows(input) {
      state.postCalls += 1;
      state.postArgs = input;
      state.snapshotIdsAtPost = store.listSnapshots(100).map((snapshot) => snapshot.id);
      if (state.postError !== undefined) throw state.postError;
      state.live = { rev: "rev-2", flows: input.flows };
      return { rev: "rev-2" };
    },
    async getRuntimeState(): Promise<RuntimeStateResponse> {
      state.runtimeCalls += 1;
      if (state.runtimeError !== undefined) throw state.runtimeError;
      return { state: "start" };
    },
  };
}

class NoopBackend implements ApprovalBackend {
  readonly kind = "none" as const;

  async requestApproval(): Promise<ApprovalTicket> {
    return { status: "approved" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: "approved" };
  }
}

let repoPath: string;
let store: SnapshotStore;

beforeEach(() => {
  repoPath = initSnapshotRepo();
  store = new SnapshotStore({ repoPath });
});

afterEach(() => {
  rmSync(repoPath, { recursive: true, force: true });
});

function commitDeploySnapshot(flows: NodeRedNode[] = baseFlows()): string {
  return store.commitSnapshot({
    flows,
    metadata: {
      caller: CALLER,
      tier: "deploy",
      note: "deploy 1",
      diff_summary: "0 added, 0 modified, 0 removed",
      deployment_type: "nodes",
      rev_before: "rev-1",
      snapshot_kind: "deploy",
    },
  }).id;
}

/** A request whose snapshotId names a real deploy snapshot so auto mode can restore it. */
function request(
  overrides: Partial<RollbackOptions> = {},
  errors = 1,
  snapshotId = commitDeploySnapshot(),
): AutoRollbackRequest {
  const base: RollbackOptions = {
    client: makeMockClient(
      { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 },
      store,
    ),
    snapshotStore: store,
    backend: new NoneApprovalBackend(),
    caller: CALLER,
    healthWatchMs: 0,
    protectedFlows: () => new Set(),
    ...overrides,
  };
  return {
    ...base,
    errors,
    deployId: "deploy-1",
    snapshotId,
    revBefore: "rev-1",
    revAfter: "rev-2",
  } as unknown as AutoRollbackRequest;
}

describe("autoRollbackPolicyFromEnv", () => {
  it("defaults to propose at threshold 1 with no env", () => {
    const parsed = autoRollbackPolicyFromEnv({});
    expect(parsed.mode).toBe("propose");
    expect(parsed.threshold).toBe(1);
    expect(DEFAULT_AUTO_ROLLBACK_MODE).toBe("propose");
    expect(DEFAULT_AUTO_ROLLBACK_THRESHOLD).toBe(1);
  });

  it("parses every mode case-insensitively and keeps an unset threshold default", () => {
    for (const mode of ["off", "propose", "auto"]) {
      const parsed = autoRollbackPolicyFromEnv({ AUTO_ROLLBACK: mode.toUpperCase() });
      expect(parsed.mode).toBe(mode);
      expect(parsed.threshold).toBe(1);
    }
  });

  it("parses a positive integer threshold and rejects the rest", () => {
    expect(autoRollbackPolicyFromEnv({ AUTO_ROLLBACK_THRESHOLD: "3" }).threshold).toBe(3);
    expect(autoRollbackPolicyFromEnv({ AUTO_ROLLBACK_THRESHOLD: " 2 " }).threshold).toBe(2);
    for (const bad of ["0", "-1", "2.5", "NaN", "nope"]) {
      expect(() => autoRollbackPolicyFromEnv({ AUTO_ROLLBACK_THRESHOLD: bad })).toThrowError(
        "AUTO_ROLLBACK_THRESHOLD must be an integer >= 1",
      );
    }
  });

  it("rejects unknown modes", () => {
    for (const bad of ["on", "yes", "none", "proposee"]) {
      expect(() => autoRollbackPolicyFromEnv({ AUTO_ROLLBACK: bad })).toThrow(/AUTO_ROLLBACK must be/);
    }
  });
});

describe("evaluateAutoRollback threshold trip per mode", () => {
  it("propose (default) trips at the threshold and offers rollback without executing", async () => {
    const req = request();
    const decision: AutoRollbackDecision = await evaluateAutoRollback(req, config("propose"));
    expect(decision.mode).toBe("propose");
    expect(decision.tripped).toBe(true);
    expect(decision.result).toBeUndefined();
    expect(decision.offer).toEqual({ tool: "rollback", args: { snapshot_id: req.snapshotId } });
  });

  it("propose stays quiet below the threshold and still offers rollback", async () => {
    const req = request({}, 0);
    const decision = await evaluateAutoRollback(req, config("propose", 2));
    expect(decision.tripped).toBe(false);
    expect(decision.mode).toBe("propose");
    expect(decision.result).toBeUndefined();
    expect(decision.offer).toEqual({ tool: "rollback", args: { snapshot_id: req.snapshotId } });
  });

  it("off never rolls back even when the threshold trips", async () => {
    const req = request();
    const decision = await evaluateAutoRollback(req, config("off"));
    expect(decision.mode).toBe("off");
    expect(decision.tripped).toBe(true);
    expect(decision.result).toBeUndefined();
    expect(decision.offer).toEqual({ tool: "rollback", args: { snapshot_id: req.snapshotId } });
  });

  it("off stays quiet below the threshold", async () => {
    const req = request({}, 0);
    const decision = await evaluateAutoRollback(req, config("off", 2));
    expect(decision.tripped).toBe(false);
    expect(decision.offer).toEqual({ tool: "rollback", args: { snapshot_id: req.snapshotId } });
  });

  it("auto stays quiet below the threshold and never executes", async () => {
    const req = request({}, 0);
    const decision = await evaluateAutoRollback(req, config("auto", 2));
    expect(decision.tripped).toBe(false);
    expect(decision.result).toBeUndefined();
    expect(decision.offer).toEqual({ tool: "rollback", args: { snapshot_id: req.snapshotId } });
  });

  it("rejects a non-integer or sub-1 threshold with ERR_SCHEMA_VALIDATION", () => {
    for (const threshold of [0, -1, 2.5, Number.NaN]) {
      let caught: unknown;
      try {
        void evaluateAutoRollback(request(), { mode: "auto", threshold });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpError);
      expect((caught as McpError).code).toBe("ERR_SCHEMA_VALIDATION");
    }
  });

  it("rejects an unknown mode with ERR_SCHEMA_VALIDATION instead of executing", () => {
    for (const mode of [
      "OFF",
      "disabled",
      "",
      "proposee",
    ] as unknown[] as unknown as AutoRollbackPolicyConfig["mode"][]) {
      let caught: unknown;
      try {
        void evaluateAutoRollback(request(), { mode, threshold: 1 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpError);
      expect((caught as McpError).code).toBe("ERR_SCHEMA_VALIDATION");
    }
  });
});

describe("evaluateAutoRollback auto mode never skips the snapshot-first path", () => {
  it("routes through rollbackFlows, which snapshots current live flows before POSTing the restore", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const options: RollbackOptions = {
      client: makeMockClient(state, store),
      snapshotStore: store,
      backend: new NoopBackend(),
      caller: CALLER,
      healthWatchMs: 0,
      protectedFlows: () => new Set(),
    };

    const decision = await evaluateAutoRollback(
      {
        ...options,
        errors: 1,
        deployId: "deploy-1",
        snapshotId: targetId,
        revBefore: "rev-1",
        revAfter: "rev-2",
      } as unknown as import("../../src/deploy/policy.js").AutoRollbackRequest,
      config("auto"),
    );

    expect(decision.tripped).toBe(true);
    expect(decision.mode).toBe("auto");
    const result = decision.result as RollbackResult;
    expect(result.restored_snapshot_id).toBe(targetId);
    expect(result.snapshot_id).toMatch(/^snap-/);
    expect(result.snapshot_id).not.toBe(targetId);
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(1);
    expect(state.postArgs?.deploymentType).toBe("flows");
    expect(state.snapshotIdsAtPost).toContain(result.snapshot_id);
    const safety = store.readSnapshot(result.snapshot_id);
    expect(safety.metadata.snapshot_kind).toBe("rollback");
    expect(safety.metadata.note).toContain("pre-rollback snapshot (restoring " + targetId + ")");
    expect(safety.metadata.diff_summary).toBe("0 added, 1 modified, 1 removed");
    expect(safety.flows).toEqual(
      liveFlows().map((node) => {
        const copy = { ...node };
        delete copy.credentials;
        return copy;
      }),
    );
    expect(safety.raw).not.toContain("secret");
    expect(safety.raw).not.toContain("credentials");
    const postedConfig = state.postArgs?.flows.find((node) => node.id === "cfg1");
    expect(postedConfig).toBeDefined();
    expect(postedConfig).not.toHaveProperty("credentials");
  });

  it("auto mode throws ERR_APPROVAL_DENIED with a resume offer when approval stays pending", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const pendingDir = mkdtempSync(join(tmpdir(), "policy-approvals-"));
    try {
      const pending: ApprovalBackend = {
        kind: "chit",
        requestApproval: async () => ({ status: "pending", chit_request_id: "chit-p" }),
        pollApproval: async () => ({ status: "pending", chit_request_id: "chit-p" }),
      };
      const req = {
        client: makeMockClient(state, store),
        snapshotStore: store,
        backend: pending,
        caller: CALLER,
        healthWatchMs: 0,
        protectedFlows: () => new Set(),
        pendingStore: new PendingApprovalStore({ dir: pendingDir }),
        approvalTimeoutMs: 100,
        pollIntervalMs: 20,
        errors: 1,
        deployId: "deploy-1",
        snapshotId: targetId,
        revBefore: "rev-1",
        revAfter: "rev-2",
      } as unknown as AutoRollbackRequest;

      let caught: unknown;
      try {
        await evaluateAutoRollback(req, config("auto"));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpError);
      const error = caught as McpError;
      expect(error.code).toBe("ERR_APPROVAL_DENIED");
      expect(error.details).toMatchObject({
        restored_snapshot_id: targetId,
        rollback: { tool: "rollback", args: { snapshot_id: targetId } },
      });
      expect(typeof error.details?.request_id).toBe("string");
      expect(state.postCalls).toBe(0);
    } finally {
      rmSync(pendingDir, { recursive: true, force: true });
    }
  });

  it("propose never calls rollbackFlows even on a trip", async () => {
    const req = request();
    const decision = await evaluateAutoRollback(req, config("propose"));
    expect(decision.result).toBeUndefined();
    expect(decision.offer).toEqual({ tool: "rollback", args: { snapshot_id: req.snapshotId } });
  });

  it("surfaces a protected-flow refusal from the snapshot-first path unchanged", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const options: RollbackOptions = {
      client: makeMockClient(state, store),
      snapshotStore: store,
      backend: new NoopBackend(),
      caller: CALLER,
      healthWatchMs: 0,
      protectedFlows: () => new Set(["tab1"]),
    };

    const decision = evaluateAutoRollback(
      {
        ...options,
        errors: 1,
        deployId: "deploy-1",
        snapshotId: commitDeploySnapshot(),
        revBefore: "rev-1",
        revAfter: "rev-2",
      } as unknown as import("../../src/deploy/policy.js").AutoRollbackRequest,
      config("auto"),
    );

    await expect(decision).rejects.toMatchObject({ code: "ERR_PROTECTED_FLOW" });
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots().length).toBeGreaterThanOrEqual(1);
  });
});
