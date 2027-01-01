import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommsRingBuffer } from "../../src/comms/buffer.js";
import type { CommsState } from "../../src/comms/client.js";
import { protectedFlows as protectedFlowsFromEnv } from "../../src/config/protected.js";
import type { DeployExecutorClient } from "../../src/deploy/executor.js";
import {
  rollbackFlows as rollbackFlowsOutcome,
  type RollbackOptions,
  type RollbackOutcome,
  type RollbackResult,
} from "../../src/deploy/rollback.js";
import { PendingApprovalStore } from "../../src/deploy/approvals.js";
import {
  NoneApprovalBackend,
  type ApprovalBackend,
  type ApprovalRequest,
  type ApprovalState,
  type ApprovalTicket,
} from "../../src/deploy/state.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode, PostFlowsRequest, RuntimeStateResponse } from "../../src/nodered/types.js";
import { SnapshotStore } from "../../src/snapshots/store.js";
import type { CommsClientLike } from "../../src/tools/comms.js";

const CALLER = "deployer";

function targetFlows(): NodeRedNode[] {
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
  const dir = mkdtempSync(join(tmpdir(), "rollback-snap-"));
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
  state: CommsState = "idle";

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

class FakeApprovalBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  readonly requests: ApprovalRequest[] = [];
  private readonly polls: ApprovalState[];

  constructor(
    private readonly initial: ApprovalState,
    polls: ApprovalState[] = [],
  ) {
    this.polls = [...polls];
  }

  queue(...statuses: ApprovalState[]): void {
    this.polls.push(...statuses);
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalTicket> {
    this.requests.push(request);
    return {
      status: this.initial,
      chit_request_id: "chit-1",
      ...(this.initial === "denied" ? { reason: "operator said no" } : {}),
    };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    const status = this.polls.shift() ?? "pending";
    return {
      status,
      chit_request_id: "chit-1",
      ...(status === "denied" ? { reason: "operator said no" } : {}),
    };
  }
}

interface MockState {
  live: { rev: string; flows: NodeRedNode[] };
  revs?: string[];
  postError?: unknown;
  postCalls: number;
  runtimeCalls: number;
  postArgs?: PostFlowsRequest;
  snapshotIdsAtPost?: string[];
  onPost?: () => void;
}

function makeMockClient(state: MockState, store: SnapshotStore): DeployExecutorClient {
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
      state.onPost?.();
      if (state.postError !== undefined) throw state.postError;
      state.live = { rev: "rev-2", flows: input.flows };
      return { rev: "rev-2" };
    },
    async getRuntimeState(): Promise<RuntimeStateResponse> {
      state.runtimeCalls += 1;
      return { state: "start" };
    },
  };
}

class PausedBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  requests = 0;
  private gate?: Promise<void>;
  private releaseGate?: () => void;

  pause(): void {
    this.gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
  }

  resume(): void {
    this.releaseGate?.();
  }

  async requestApproval(): Promise<ApprovalTicket> {
    this.requests += 1;
    return { status: "pending", chit_request_id: "chit-p" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    if (this.gate) {
      await this.gate;
      return { status: "approved", chit_request_id: "chit-p" };
    }
    return { status: "pending", chit_request_id: "chit-p" };
  }
}

function approvedRollback(outcome: RollbackOutcome): RollbackResult {
  if (!("snapshot_id" in outcome)) {
    throw new Error(`expected an approved rollback, got pending request ${outcome.request_id}`);
  }
  return outcome;
}

async function rollbackFlows(options: RollbackOptions): Promise<RollbackResult> {
  return approvedRollback(await rollbackFlowsOutcome(options));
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
let pendingDir: string;
let store: SnapshotStore;
let now: number;
let sequence: number;

beforeEach(() => {
  repoPath = initSnapshotRepo();
  pendingDir = mkdtempSync(join(tmpdir(), "rollback-approvals-"));
  now = 1_700_000_000_000;
  sequence = 0;
  store = new SnapshotStore({ repoPath, now: () => (now += 1000) });
});

afterEach(() => {
  rmSync(repoPath, { recursive: true, force: true });
  rmSync(pendingDir, { recursive: true, force: true });
});

function commitDeploySnapshot(flows: NodeRedNode[] = targetFlows(), revAfter?: string): string {
  sequence += 1;
  return store.commitSnapshot({
    flows,
    metadata: {
      caller: CALLER,
      tier: "deploy",
      note: `deploy ${sequence}`,
      diff_summary: "0 added, 0 modified, 0 removed",
      deployment_type: "nodes",
      rev_before: `rev-${sequence}`,
      snapshot_kind: "deploy",
      ...(revAfter !== undefined ? { rev_after: revAfter } : {}),
    },
  }).id;
}

function baseOptions(state: MockState, overrides: Partial<RollbackOptions> = {}): RollbackOptions {
  return {
    client: makeMockClient(state, store),
    snapshotStore: store,
    pendingStore: new PendingApprovalStore({ dir: pendingDir }),
    backend: new NoneApprovalBackend(),
    caller: CALLER,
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

describe("rollbackFlows", () => {
  it("snapshots current live flows (credential-stripped) before POSTing the target snapshot with flows deployment", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = {
      live: { rev: "rev-1", flows: liveFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const comms = new FakeComms();

    const result = await rollbackFlows(
      baseOptions(state, { comms, healthWatchMs: 30, healthPollIntervalMs: 10 }),
    );

    expect(result.restored_snapshot_id).toBe(targetId);
    expect(result.rev_before).toBe("rev-1");
    expect(result.rev_after).toBe("rev-2");
    expect(result.approval).toEqual({ backend: "none", status: "approved" });
    expect(result.health_watch).toEqual({ skipped: false, watched_ms: 30 });
    expect(result.snapshot_id).toMatch(/^snap-/);

    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(1);
    expect(state.postArgs?.rev).toBe("rev-1");
    expect(state.postArgs?.deploymentType).toBe("flows");
    expect(state.postArgs?.flows).toEqual(targetFlows());
    expect(state.snapshotIdsAtPost).toContain(result.snapshot_id);
    expect(state.snapshotIdsAtPost).toContain(targetId);

    const safety = store.readSnapshot(result.snapshot_id);
    expect(safety.metadata).toMatchObject({
      caller: CALLER,
      tier: "deploy",
      deployment_type: "flows",
      rev_before: "rev-1",
      snapshot_kind: "rollback",
    });
    expect(safety.metadata.note).toContain(targetId);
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

  it("strips credentials from a legacy target snapshot before POST", async () => {
    const unstrippedTarget = targetFlows().map((node) =>
      node.id === "cfg1" ? { ...node, credentials: { password: "old-secret" } } : node,
    );
    const targetId = commitDeploySnapshot(unstrippedTarget);
    expect(store.readSnapshot(targetId).raw).toContain("old-secret");
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };

    const result = await rollbackFlows(baseOptions(state));

    expect(state.postCalls).toBe(1);
    expect(state.postArgs?.flows).toEqual(targetFlows());
    const postedConfig = state.postArgs?.flows.find((node) => node.id === "cfg1");
    expect(postedConfig).toBeDefined();
    expect(postedConfig).not.toHaveProperty("credentials");
    expect(JSON.stringify(state.postArgs?.flows)).not.toContain("old-secret");
    expect(JSON.stringify(state.postArgs?.flows)).not.toContain("credentials");

    const safety = store.readSnapshot(result.snapshot_id);
    expect(safety.raw).not.toContain("old-secret");
    expect(safety.raw).not.toContain("credentials");
  });

  it("refuses with ERR_APPROVAL_DENIED and does not POST when the approval backend denies", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("denied");

    const error = await rejectsWithCode(
      rollbackFlows(baseOptions(state, { backend })),
      "ERR_APPROVAL_DENIED",
    );
    expect(error.details).toMatchObject({
      restored_snapshot_id: targetId,
      backend: "chit",
      status: "denied",
      reason: "operator said no",
      chit_request_id: "chit-1",
    });
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]).toMatchObject({ base_rev: "rev-1", deployment_type: "flows" });
    expect(backend.requests[0]?.binding_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  it("returns pending at the timeout and resumes the same request once approved later", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("pending");
    const options = baseOptions(state, { backend, approvalTimeoutMs: 300, pollIntervalMs: 100 });

    const first = await rollbackFlowsOutcome(options);
    expect("status" in first && first.status).toBe("pending");
    if (!("status" in first)) throw new Error("expected pending rollback");
    expect(first.restored_snapshot_id).toBe(targetId);
    expect(first.request_id).toBeTruthy();
    expect(first.approval).toMatchObject({
      backend: "chit",
      status: "pending",
      chit_request_id: "chit-1",
    });
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
    expect(backend.requests).toHaveLength(1);

    // A pending Chit request cannot be settled under the none backend.
    const downgraded = await rejectsWithCode(
      rollbackFlowsOutcome({ ...options, backend: new NoneApprovalBackend(), requestId: first.request_id }),
      "ERR_APPROVAL_DENIED",
    );
    expect(downgraded.details).toMatchObject({
      request_id: first.request_id,
      created_backend: "chit",
      current_backend: "none",
    });
    expect(state.postCalls).toBe(0);

    // Minutes later the approver accepts; resuming polls the same request, not a new one.
    backend.queue("approved");
    const resumed = await rollbackFlowsOutcome({ ...options, requestId: first.request_id });
    expect(approvedRollback(resumed).restored_snapshot_id).toBe(targetId);
    expect(backend.requests).toHaveLength(1);
    expect(state.postCalls).toBe(1);
  });

  it("refuses a second concurrent settlement of the same pending request", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new PausedBackend();
    const options = baseOptions(state, { backend, approvalTimeoutMs: 200, pollIntervalMs: 10 });
    const first = await rollbackFlowsOutcome(options);
    if (!("status" in first)) throw new Error("expected pending rollback");

    backend.pause();
    const inFlight = rollbackFlowsOutcome({ ...options, requestId: first.request_id });
    const duplicate = await rejectsWithCode(
      rollbackFlowsOutcome({ ...options, requestId: first.request_id }),
      "ERR_SCHEMA_VALIDATION",
    );
    expect(duplicate.message).toMatch(/already being settled/);
    backend.resume();
    const settled = await inFlight;
    expect(approvedRollback(settled).restored_snapshot_id).toBe(first.restored_snapshot_id);
    expect(state.postCalls).toBe(1);
  });

  it("refuses on resume when the live flows changed since planning even at the same rev", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("pending");
    const options = baseOptions(state, { backend, approvalTimeoutMs: 200, pollIntervalMs: 10 });
    const first = await rollbackFlowsOutcome(options);
    if (!("status" in first)) throw new Error("expected pending rollback");

    state.live = {
      rev: "rev-1",
      flows: liveFlows().map((node) => (node.id === "n2" ? { ...node, name: "Edited In Place" } : node)),
    };
    backend.queue("approved");
    const error = await rejectsWithCode(
      rollbackFlowsOutcome({ ...options, requestId: first.request_id }),
      "ERR_STALE_REV",
    );
    expect(error.message).toMatch(/changed since rollback planning/);
    expect(state.postCalls).toBe(0);
  });

  it("sends the caller, diff summary, affected tabs and protected flag with the approval request", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("pending");

    await rollbackFlowsOutcome(
      baseOptions(state, {
        backend,
        protectedFlows: () => new Set(["tab1"]),
        note: "protected: restore heating after bad deploy",
        approvalTimeoutMs: 200,
        pollIntervalMs: 100,
      }),
    );
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]).toMatchObject({
      caller: CALLER,
      affected_tabs: ["Test Tab"],
      protected: true,
      note: "protected: restore heating after bad deploy",
    });
    expect(backend.requests[0]?.diff_summary).toContain("1 modified");
    expect(backend.requests[0]?.diff_summary).toContain("Test Tab");
  });

  it("executes after a chit approval transitions from pending to approved", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("pending", ["pending", "approved"]);

    const result = await rollbackFlows(baseOptions(state, { backend, approvalTimeoutMs: 1000 }));
    expect(result.approval).toEqual({ backend: "chit", status: "approved", chit_request_id: "chit-1" });
    expect(result.restored_snapshot_id).toBe(targetId);
    expect(state.postCalls).toBe(1);
  });

  it("rejects ERR_STALE_REV with no snapshot or POST when the live rev changes after planning", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = {
      live: { rev: "rev-1", flows: liveFlows() },
      revs: ["rev-1", "rev-other"],
      postCalls: 0,
      runtimeCalls: 0,
    };

    const error = await rejectsWithCode(rollbackFlows(baseOptions(state)), "ERR_STALE_REV");
    expect(error.details).toMatchObject({
      restored_snapshot_id: targetId,
      expected_rev: "rev-1",
      live_rev: "rev-other",
    });
    expect(state.postCalls).toBe(0);
    expect(state.runtimeCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  it("maps a 409 from POST to ERR_STALE_REV without retrying and reports snapshot + rollback details", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = {
      live: { rev: "rev-1", flows: liveFlows() },
      postError: new McpError("ERR_STALE_REV", "POST /flows returned 409: rev mismatch", { status: 409 }),
      postCalls: 0,
      runtimeCalls: 0,
    };

    const error = await rejectsWithCode(rollbackFlows(baseOptions(state)), "ERR_STALE_REV");
    expect(state.postCalls).toBe(1);
    expect(state.runtimeCalls).toBe(0);
    expect(error.details?.status).toBe(409);
    expect(error.details?.restored_snapshot_id).toBe(targetId);
    expect(typeof error.details?.snapshot_id).toBe("string");
    expect(error.details?.rollback).toEqual({
      tool: "rollback",
      args: { snapshot_id: error.details?.snapshot_id },
    });
    expect(store.readSnapshot(String(error.details?.snapshot_id)).metadata.snapshot_kind).toBe("rollback");
  });

  it("defaults to the latest non-rollback deploy snapshot and skips prior rollback safety snapshots", async () => {
    const deployId = commitDeploySnapshot();
    const rollbackId = store.commitSnapshot({
      flows: liveFlows(),
      metadata: {
        caller: CALLER,
        tier: "deploy",
        note: "pre-rollback snapshot",
        diff_summary: "1 added, 1 modified, 0 removed",
        deployment_type: "flows",
        rev_before: "rev-live",
        snapshot_kind: "rollback",
      },
    }).id;
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };

    const result = await rollbackFlows(baseOptions(state));
    expect(result.restored_snapshot_id).toBe(deployId);
    expect(result.restored_snapshot_id).not.toBe(rollbackId);

    const explicitState: MockState = {
      live: { rev: "rev-1", flows: liveFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const explicit = await rollbackFlows(baseOptions(explicitState, { snapshotId: rollbackId }));
    expect(explicit.restored_snapshot_id).toBe(rollbackId);
  });

  it("refuses when no deploy snapshot exists", async () => {
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    await rejectsWithCode(rollbackFlows(baseOptions(state)), "ERR_SCHEMA_VALIDATION");
    expect(state.postCalls).toBe(0);
  });

  it("refuses with ERR_PROTECTED_FLOW and POSTs nothing when the snapshot touches a protected flow and Chit is off", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };

    const error = await rejectsWithCode(
      rollbackFlows(baseOptions(state, { protectedFlows: () => new Set(["tab1"]) })),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({
      restored_snapshot_id: targetId,
      protected_tabs: ["tab1"],
      backend: "none",
    });
    expect(state.postCalls).toBe(0);
    expect(state.runtimeCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  it("fails closed for unset and empty allowlists and rolls back with explicit opt-out", async () => {
    commitDeploySnapshot();
    for (const env of [{}, { NODE_RED_PROTECTED_FLOWS: "" }]) {
      const state: MockState = {
        live: { rev: "rev-1", flows: liveFlows() },
        postCalls: 0,
        runtimeCalls: 0,
      };
      const error = await rejectsWithCode(
        rollbackFlows(baseOptions(state, { protectedFlows: () => protectedFlowsFromEnv(env) })),
        "ERR_PROTECTED_FLOW",
      );
      expect(error.details).toMatchObject({ protected_tabs: ["tab1"], backend: "none" });
      expect(state.postCalls).toBe(0);
    }

    const optOutState: MockState = {
      live: { rev: "rev-1", flows: liveFlows() },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const result = await rollbackFlows(
      baseOptions(optOutState, {
        protectedFlows: () => protectedFlowsFromEnv({ NODE_RED_PROTECTED_FLOWS: "none" }),
      }),
    );
    expect(optOutState.postCalls).toBe(1);
    expect(result.restored_snapshot_id).toBeDefined();
  });

  it("requires a protected note flag with the Chit backend enabled and requests no approval without one", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("approved");

    const error = await rejectsWithCode(
      rollbackFlows(baseOptions(state, { backend, protectedFlows: () => new Set(["Test Tab"]) })),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({ protected_tabs: ["tab1"], backend: "chit" });
    expect(backend.requests).toHaveLength(0);
    expect(state.postCalls).toBe(0);
  });

  it("executes a protected rollback through Chit approval when the note flags protected", async () => {
    const targetId = commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const backend = new FakeApprovalBackend("approved");

    const result = await rollbackFlows(
      baseOptions(state, {
        backend,
        protectedFlows: () => new Set(["tab1"]),
        note: "protected: restore heating after bad deploy",
      }),
    );
    expect(result.restored_snapshot_id).toBe(targetId);
    expect(result.approval).toMatchObject({ backend: "chit", status: "approved" });
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]?.note).toBe("protected: restore heating after bad deploy");
    expect(state.postCalls).toBe(1);
  });

  it("fails closed with ERR_PROTECTED_FLOW when the allowlist grows while approval is pending", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const allowlist = new Set<string>();
    const backend = new FakeApprovalBackend("pending", ["approved"]);
    const request = backend.requestApproval.bind(backend);
    backend.requestApproval = async (approvalRequest) => {
      allowlist.add("tab1");
      return request(approvalRequest);
    };

    const error = await rejectsWithCode(
      rollbackFlows(
        baseOptions(state, {
          backend,
          protectedFlows: () => allowlist,
          approvalTimeoutMs: 1000,
        }),
      ),
      "ERR_PROTECTED_FLOW",
    );
    expect(error.details).toMatchObject({ protected_tabs: ["tab1"], backend: "chit" });
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  it("does not treat a credential-only difference as touching a protected flow", async () => {
    const credTarget = targetFlows().map((node) => (node.id === "cfg1" ? { ...node, z: "tab1" } : node));
    commitDeploySnapshot(credTarget);
    const credLive = credTarget.map((node) =>
      node.id === "cfg1" ? { ...node, credentials: { password: "secret" } } : node,
    );
    const state: MockState = { live: { rev: "rev-1", flows: credLive }, postCalls: 0, runtimeCalls: 0 };

    const result = await rollbackFlows(baseOptions(state, { protectedFlows: () => new Set(["tab1"]) }));
    expect(result.rev_before).toBe("rev-1");
    expect(state.postCalls).toBe(1);
    const postedConfig = state.postArgs?.flows.find((node) => node.id === "cfg1");
    expect(postedConfig).not.toHaveProperty("credentials");
  });

  it("throws ERR_POST_DEPLOY_ERRORS with rollback details when post-restore runtime verification fails", async () => {
    commitDeploySnapshot();
    const state: MockState = { live: { rev: "rev-1", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const options = baseOptions(state);
    const client = options.client;
    options.client = {
      ...client,
      async getRuntimeState(): Promise<RuntimeStateResponse> {
        throw new Error("runtime unavailable");
      },
    };

    const error = await rejectsWithCode(rollbackFlows(options), "ERR_POST_DEPLOY_ERRORS");
    expect(error.details?.rollback).toEqual({
      tool: "rollback",
      args: { snapshot_id: error.details?.snapshot_id },
    });
    expect(error.details?.restored_snapshot_id).toBeDefined();
  });

  it("refuses with ERR_STALE_REV naming affected nodes when live rev differs from the deploy's recorded rev_after", async () => {
    const targetId = commitDeploySnapshot(targetFlows(), "rev-1");
    const state: MockState = { live: { rev: "rev-2", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const error = await rejectsWithCode(rollbackFlows(baseOptions(state)), "ERR_STALE_REV");
    expect(error.message).toContain("n3");
    expect(error.message).toContain("n2");
    expect(error.details).toMatchObject({
      restored_snapshot_id: targetId,
      expected_rev: "rev-1",
      live_rev: "rev-2",
      acknowledge: { tool: "rollback", args: { snapshot_id: targetId, acknowledge_changes: true } },
    });
    const affected = error.details?.affected_nodes as Array<{ id: string; change: string }>;
    expect(affected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "n3", change: "added" }),
        expect.objectContaining({ id: "n2", change: "modified" }),
      ]),
    );
    expect(state.postCalls).toBe(0);
    expect(store.listSnapshots()).toHaveLength(1);
  });

  it("rolls back when the live rev differs and acknowledgeChanges is true", async () => {
    const targetId = commitDeploySnapshot(targetFlows(), "rev-1");
    const state: MockState = { live: { rev: "rev-2", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const result = await rollbackFlows(baseOptions(state, { acknowledgeChanges: true }));
    expect(result.restored_snapshot_id).toBe(targetId);
    expect(state.postCalls).toBe(1);
    expect(result.rev_before).toBe("rev-2");
  });

  it("rolls back straight after deploy when live rev matches the recorded rev_after", async () => {
    const targetId = commitDeploySnapshot(targetFlows(), "rev-2");
    const state: MockState = { live: { rev: "rev-2", flows: liveFlows() }, postCalls: 0, runtimeCalls: 0 };
    const result = await rollbackFlows(baseOptions(state));
    expect(result.restored_snapshot_id).toBe(targetId);
    expect(result).not.toHaveProperty("warnings");
    expect(state.postCalls).toBe(1);
    expect(store.readSnapshot(result.snapshot_id).metadata.rev_after).toBe("rev-2");
  });

  it("warns when a rollback restores a config node whose stored credentials Node-RED deleted", async () => {
    const targetId = commitDeploySnapshot(targetFlows(), "rev-2");
    const flowsWithoutCfg = liveFlows().filter((node) => node.id !== "cfg1");
    const state: MockState = {
      live: { rev: "rev-2", flows: flowsWithoutCfg },
      postCalls: 0,
      runtimeCalls: 0,
    };
    const result = await rollbackFlows(baseOptions(state));
    expect(result.restored_snapshot_id).toBe(targetId);
    expect(result.warnings).toEqual([expect.objectContaining({ node_id: "cfg1", type: "mqtt-broker" })]);
    expect(result.warnings?.[0]?.message).toContain("credentials");
    expect(state.postCalls).toBe(1);
  });
});
