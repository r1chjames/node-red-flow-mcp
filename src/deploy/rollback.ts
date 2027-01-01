import { randomUUID } from "node:crypto";
import { approvalBindingHash } from "../chit/client.js";
import { protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import { CONFIG_FLOW_ID, computeDraftDiff, flowKeyOf, stripCredentialValues } from "../diff/diff.js";
import { McpError } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import type { SnapshotMetadata, SnapshotStore } from "../snapshots/store.js";
import type { CommsClientLike } from "../tools/comms.js";
import { computeBlastRadius } from "../validate/blast.js";
import type { DeployExecutorClient } from "./executor.js";
import { MAX_ERROR_PAYLOADS, prepareCommsWatch, watchCommsHealth, type PreparedWatch } from "./health.js";
import {
  claimApprovalSettlement,
  releaseApprovalSettlement,
  sharedPendingApprovalStore,
  ticketFromRecord,
  waitForApprovalDecision,
  type PendingApprovalRecord,
  type PendingApprovalStore,
} from "./approvals.js";
import {
  approvalDiffSummary,
  PROTECTED_NOTE_FLAG,
  type ApprovalBackend,
  type ApprovalRequest,
  type ApprovalTicket,
  type DeployHealthWatch,
} from "./state.js";

const DEFAULT_HEALTH_WATCH_MS = 30_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 250;
const DEFAULT_HEALTH_CONNECT_TIMEOUT_MS = 1_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 25_000;
const DEFAULT_APPROVAL_POLL_INTERVAL_MS = 1_000;

export interface RollbackOptions {
  client: DeployExecutorClient;
  snapshotStore: SnapshotStore;
  backend: ApprovalBackend;
  caller: string;
  snapshotId?: string;
  comms?: CommsClientLike | (() => CommsClientLike);
  healthWatchMs?: number;
  healthPollIntervalMs?: number;
  healthConnectTimeoutMs?: number;
  approvalTimeoutMs?: number;
  pollIntervalMs?: number;
  acknowledgeChanges?: boolean;
  /** Protected tab ids/labels; defaults to the env/file allowlist, which fails closed. */
  protectedFlows?: () => Set<string>;
  /** Caller note for the approval request; a protected rollback must flag "protected". */
  note?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Persisted pending approval requests; defaults to the shared store. */
  pendingStore?: PendingApprovalStore;
  /** Resume a pending approval request returned by an earlier call instead of creating a new one. */
  requestId?: string;
}

export interface AffectedNode {
  id: string;
  type: string;
  name?: string;
  change: "added" | "modified" | "removed";
}
export interface RollbackWarning {
  node_id: string;
  type: string;
  name?: string;
  message: string;
}
export interface RollbackResult {
  snapshot_id: string;
  restored_snapshot_id: string;
  rev_before: string;
  rev_after: string;
  approval: { backend: string; status: "approved"; chit_request_id?: string };
  health_watch: DeployHealthWatch;
  warnings?: RollbackWarning[];
}

export interface RollbackPendingResult {
  status: "pending";
  request_id: string;
  restored_snapshot_id: string;
  approval: { backend: string; status: "pending"; chit_request_id?: string };
}

export type RollbackOutcome = RollbackResult | RollbackPendingResult;

function selectTarget(
  store: SnapshotStore,
  snapshotId: string | undefined,
): {
  metadata: SnapshotMetadata;
  flows: NodeRedNode[];
} {
  if (snapshotId !== undefined) {
    const snapshot = store.readSnapshot(snapshotId);
    return { metadata: snapshot.metadata, flows: snapshot.flows };
  }
  const snapshots = store.listSnapshots(Number.MAX_SAFE_INTEGER);
  const chosen = snapshots.find((snapshot) => (snapshot.snapshot_kind ?? "deploy") !== "rollback");
  if (!chosen) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      "no deploy snapshot available to roll back to; pass snapshot_id explicitly",
      {},
    );
  }
  const snapshot = store.readSnapshot(chosen.id);
  return { metadata: snapshot.metadata, flows: snapshot.flows };
}

function approvalDenied(
  backend: ApprovalBackend,
  ticket: ApprovalTicket,
  restoredSnapshotId: string,
  detail?: string,
): McpError {
  const message =
    detail ??
    `rollback to ${restoredSnapshotId} approval ${ticket.status}${ticket.reason ? `: ${ticket.reason}` : ""}`;
  return new McpError("ERR_APPROVAL_DENIED", message, {
    restored_snapshot_id: restoredSnapshotId,
    backend: backend.kind,
    status: ticket.status,
    ...(ticket.chit_request_id !== undefined ? { chit_request_id: ticket.chit_request_id } : {}),
    ...(ticket.reason !== undefined ? { reason: ticket.reason } : {}),
  });
}

function touchedFromDiff(diff: ReturnType<typeof computeDraftDiff>): Set<string> {
  const touched = new Set<string>();
  for (const flow of diff.flows) {
    for (const node of flow.added) touched.add(node.id);
    for (const node of flow.modified) touched.add(node.id);
  }
  return touched;
}

function nodeLabel(node: { id: string; type: string; name?: string }): string {
  return `${node.id} (${node.type})${node.name !== undefined ? ` ${node.name}` : ""}`;
}
function changesSinceDeploy(
  targetFlows: NodeRedNode[],
  liveFlows: NodeRedNode[],
): { affected: AffectedNode[]; warnings: RollbackWarning[] } {
  // Credentials are never posted back, so credential differences must not count as changes.
  const diff = computeDraftDiff(stripCredentialValues(targetFlows), stripCredentialValues(liveFlows), "");
  const affected: AffectedNode[] = [];
  const warnings: RollbackWarning[] = [];
  for (const flow of diff.flows) {
    for (const node of flow.added)
      affected.push({
        id: node.id,
        type: node.type,
        ...(node.name !== undefined ? { name: node.name } : {}),
        change: "added",
      });
    for (const node of flow.modified)
      affected.push({
        id: node.id,
        type: node.type,
        ...(node.name !== undefined ? { name: node.name } : {}),
        change: "modified",
      });
    for (const node of flow.removed) {
      affected.push({
        id: node.id,
        type: node.type,
        ...(node.name !== undefined ? { name: node.name } : {}),
        change: "removed",
      });
      if (node.node !== undefined && flowKeyOf(node.node) === CONFIG_FLOW_ID) {
        warnings.push({
          node_id: node.id,
          type: node.type,
          ...(node.name !== undefined ? { name: node.name } : {}),
          message: `restoring ${nodeLabel(node)} cannot restore its credentials: Node-RED deleted its stored credentials when the node was removed from the live flows`,
        });
      }
    }
  }
  return { affected, warnings };
}

export async function rollbackFlows(options: RollbackOptions): Promise<RollbackOutcome> {
  const client = options.client;
  const store = options.snapshotStore;
  const pendingStore = options.pendingStore ?? sharedPendingApprovalStore();
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_APPROVAL_POLL_INTERVAL_MS;
  const timeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;

  let pending: PendingApprovalRecord;
  let ticket: ApprovalTicket;
  if (options.requestId !== undefined) {
    const existing = pendingStore.get(options.requestId);
    if (!existing) {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `rollback approval request ${options.requestId} not found`,
        {
          request_id: options.requestId,
        },
      );
    }
    if (existing.tool !== "rollback") {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `approval request ${options.requestId} was created for ${existing.tool}, not rollback`,
        { request_id: options.requestId, tool: existing.tool },
      );
    }
    if (existing.owner !== options.caller) {
      throw new McpError(
        "ERR_TIER_FORBIDDEN",
        `rollback approval request ${options.requestId} is owned by another client`,
        { request_id: options.requestId },
      );
    }
    if (existing.backend !== options.backend.kind) {
      throw new McpError(
        "ERR_APPROVAL_DENIED",
        `rollback approval request ${options.requestId} was created with ${existing.backend} approval backend; refusing to settle with ${options.backend.kind} backend`,
        {
          request_id: options.requestId,
          created_backend: existing.backend,
          current_backend: options.backend.kind,
        },
      );
    }
    if (options.snapshotId !== undefined && existing.args.snapshot_id !== options.snapshotId) {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `rollback approval request ${options.requestId} was created for a different snapshot`,
        { request_id: options.requestId, snapshot_id: options.snapshotId },
      );
    }
    if (
      options.acknowledgeChanges !== undefined &&
      existing.args.acknowledge_changes !== options.acknowledgeChanges
    ) {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `rollback approval request ${options.requestId} was created with different acknowledge_changes`,
        { request_id: options.requestId },
      );
    }
    if (options.note !== undefined && existing.request.note !== options.note) {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `rollback approval request ${options.requestId} was created with a different note`,
        { request_id: options.requestId },
      );
    }
    pending = existing;
    ticket = ticketFromRecord(existing);
  } else {
    const target = selectTarget(store, options.snapshotId);
    const live = await client.getFlows();
    const { affected, warnings } = changesSinceDeploy(target.flows, live.flows);
    const recordedRev = target.metadata.rev_after;
    if (recordedRev !== undefined && live.rev !== recordedRev && options.acknowledgeChanges !== true) {
      const list = affected.map((node) => `${nodeLabel(node)} [${node.change}]`).join(", ");
      throw new McpError(
        "ERR_STALE_REV",
        `rollback to ${target.metadata.id} refused: live rev ${live.rev} differs from ${recordedRev} recorded after its deploy; ${
          affected.length > 0
            ? `${affected.length} node(s) changed since then: ${list}`
            : "no node-level changes were detected"
        }; pass acknowledge_changes: true to overwrite them`,
        {
          restored_snapshot_id: target.metadata.id,
          expected_rev: recordedRev,
          live_rev: live.rev,
          affected_nodes: affected,
          acknowledge: {
            tool: "rollback",
            args: { snapshot_id: target.metadata.id, acknowledge_changes: true },
          },
          ...(warnings.length > 0 ? { credential_warnings: warnings } : {}),
        },
      );
    }
    const note = options.note ?? `rollback to ${target.metadata.id}`;
    // Credentials are never posted back, so they must not count as a touched protected flow.
    const restoreFlows = stripCredentialValues(target.flows);
    const protectedTabsOf = (baseFlows: NodeRedNode[]): string[] =>
      computeBlastRadius(
        { flows: restoreFlows, ops: [] },
        {
          base_flows: stripCredentialValues(baseFlows),
          protectedFlows: options.protectedFlows?.() ?? protectedFlowsFromEnv(),
        },
      ).protected_tabs;
    const protectedTabs = protectedTabsOf(live.flows);
    if (protectedTabs.length > 0) {
      const tabsLabel = protectedTabs.join(", ");
      if (options.backend.kind !== "chit") {
        throw new McpError(
          "ERR_PROTECTED_FLOW",
          `rollback to ${target.metadata.id} touches protected flow(s) [${tabsLabel}]; approval is mandatory and the Chit backend is disabled (DEPLOY_APPROVAL=none): edit the flow in the Node-RED editor, or enable Chit (DEPLOY_APPROVAL=chit)`,
          {
            restored_snapshot_id: target.metadata.id,
            protected_tabs: protectedTabs,
            backend: options.backend.kind,
          },
        );
      }
      if (!PROTECTED_NOTE_FLAG.test(note)) {
        throw new McpError(
          "ERR_PROTECTED_FLOW",
          `rollback to ${target.metadata.id} touches protected flow(s) [${tabsLabel}]; flag explicitly in note (include "protected" and the reason) so Chit approval can be requested`,
          {
            restored_snapshot_id: target.metadata.id,
            protected_tabs: protectedTabs,
            backend: options.backend.kind,
          },
        );
      }
    }
    const plannedDiff = computeDraftDiff(stripCredentialValues(live.flows), restoreFlows, live.rev);
    const requestId = randomUUID();
    const changedTabs = plannedDiff.flows.filter((flow) => flow.changed).map((flow) => flow.label);
    const request: ApprovalRequest = {
      deploy_id: `rollback-${target.metadata.id}`,
      binding_hash: approvalBindingHash({
        diff: plannedDiff,
        base_rev: live.rev,
        deployment_type: "flows",
      }),
      base_rev: live.rev,
      deployment_type: "flows",
      note,
      caller: options.caller,
      diff_summary: approvalDiffSummary(plannedDiff.totals, changedTabs),
      affected_tabs: changedTabs,
      protected: protectedTabs.length > 0,
    };
    const initial = await options.backend.requestApproval(request);
    if (initial.status === "denied" || initial.status === "expired") {
      throw approvalDenied(options.backend, initial, target.metadata.id);
    }
    const nowIso = new Date(now()).toISOString();
    pending = {
      request_id: requestId,
      owner: options.caller,
      tool: "rollback",
      backend: options.backend.kind,
      args: {
        snapshot_id: target.metadata.id,
        ...(options.acknowledgeChanges !== undefined
          ? { acknowledge_changes: options.acknowledgeChanges }
          : {}),
        note,
      },
      request,
      ...(initial.chit_request_id !== undefined ? { chit_request_id: initial.chit_request_id } : {}),
      protected_tabs: protectedTabs,
      created_at: nowIso,
      updated_at: nowIso,
    };
    if (initial.status === "pending") pendingStore.save(pending);
    ticket = initial;
  }

  if (!claimApprovalSettlement(pending.request_id)) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      `rollback approval request ${pending.request_id} is already being settled`,
      { request_id: pending.request_id },
    );
  }
  try {
    return await settleRollback(options, pending, ticket, {
      pendingStore,
      now,
      sleep,
      pollIntervalMs,
      timeoutMs,
    });
  } finally {
    releaseApprovalSettlement(pending.request_id);
  }
}

async function settleRollback(
  options: RollbackOptions,
  pendingInput: PendingApprovalRecord,
  ticket: ApprovalTicket,
  env: {
    pendingStore: PendingApprovalStore;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    pollIntervalMs: number;
    timeoutMs: number;
  },
): Promise<RollbackOutcome> {
  const client = options.client;
  const store = options.snapshotStore;
  const { pendingStore, now, sleep, pollIntervalMs, timeoutMs } = env;
  let pending = pendingInput;
  const outcome = await waitForApprovalDecision({
    backend: options.backend,
    request: pending.request,
    ticket,
    timeoutMs,
    pollIntervalMs,
    now,
    sleep,
  });

  const restoredSnapshotId = typeof pending.args.snapshot_id === "string" ? pending.args.snapshot_id : "";
  if (outcome.status === "pending") {
    if (
      outcome.ticket.chit_request_id !== undefined &&
      outcome.ticket.chit_request_id !== pending.chit_request_id
    ) {
      pending = {
        ...pending,
        chit_request_id: outcome.ticket.chit_request_id,
        updated_at: new Date(now()).toISOString(),
      };
    }
    pendingStore.save(pending);
    return {
      status: "pending",
      request_id: pending.request_id,
      restored_snapshot_id: restoredSnapshotId,
      approval: {
        backend: options.backend.kind,
        status: "pending",
        ...(pending.chit_request_id !== undefined ? { chit_request_id: pending.chit_request_id } : {}),
      },
    };
  }
  if (outcome.status === "denied" || outcome.status === "expired") {
    pendingStore.delete(pending.request_id);
    throw approvalDenied(options.backend, outcome.ticket, restoredSnapshotId);
  }

  pendingStore.delete(pending.request_id);
  const approvedTicket = outcome.ticket;
  const target = selectTarget(store, restoredSnapshotId);
  const restoreFlows = stripCredentialValues(target.flows);
  const plannedRev = pending.request.base_rev;
  const plannedProtectedTabs = pending.protected_tabs ?? [];

  // Re-fetch right before snapshotting/POSTing so a concurrent deploy cannot be clobbered.
  const current = await client.getFlows();
  if (current.rev !== plannedRev) {
    throw new McpError(
      "ERR_STALE_REV",
      `live rev ${current.rev} changed since rollback planning (expected ${plannedRev}); no restore executed`,
      {
        restored_snapshot_id: target.metadata.id,
        expected_rev: plannedRev,
        live_rev: current.rev,
      },
    );
  }

  const { warnings } = changesSinceDeploy(target.flows, current.flows);
  const diff = computeDraftDiff(stripCredentialValues(current.flows), restoreFlows, current.rev);
  const currentHash = approvalBindingHash({
    diff,
    base_rev: plannedRev,
    deployment_type: "flows",
  });
  if (currentHash !== pending.request.binding_hash) {
    throw new McpError("ERR_STALE_REV", `live flows changed since rollback planning; no restore executed`, {
      restored_snapshot_id: target.metadata.id,
      expected_binding_hash: pending.request.binding_hash,
      current_binding_hash: currentHash,
    });
  }
  const diffSummary = `${diff.totals.added} added, ${diff.totals.modified} modified, ${diff.totals.removed} removed`;
  const touched = touchedFromDiff(diff);
  const protectedTabsOf = (baseFlows: NodeRedNode[]): string[] =>
    computeBlastRadius(
      { flows: restoreFlows, ops: [] },
      {
        base_flows: stripCredentialValues(baseFlows),
        protectedFlows: options.protectedFlows?.() ?? protectedFlowsFromEnv(),
      },
    ).protected_tabs;
  const newlyProtected = protectedTabsOf(current.flows).filter((id) => !plannedProtectedTabs.includes(id));
  if (newlyProtected.length > 0) {
    const tabsLabel = newlyProtected.join(", ");
    throw new McpError(
      "ERR_PROTECTED_FLOW",
      options.backend.kind === "chit"
        ? `rollback to ${target.metadata.id} now touches protected flow(s) [${tabsLabel}] that were not protected when approval was requested; submit a new rollback with a note flagging "protected" so Chit approval can be requested`
        : `rollback to ${target.metadata.id} now touches protected flow(s) [${tabsLabel}]; approval is mandatory and the Chit backend is disabled (DEPLOY_APPROVAL=none)`,
      {
        restored_snapshot_id: target.metadata.id,
        protected_tabs: newlyProtected,
        backend: options.backend.kind,
      },
    );
  }

  const safety = store.commitSnapshot({
    flows: stripCredentialValues(current.flows),
    metadata: {
      caller: options.caller,
      tier: "deploy",
      note: `pre-rollback snapshot (restoring ${target.metadata.id})`,
      diff_summary: diffSummary,
      deployment_type: "flows",
      rev_before: current.rev,
      snapshot_kind: "rollback",
      ...(approvedTicket.chit_request_id !== undefined
        ? { chit_request_id: approvedTicket.chit_request_id }
        : {}),
    },
  });

  const healthWatchMs = options.healthWatchMs ?? DEFAULT_HEALTH_WATCH_MS;
  const watch: PreparedWatch =
    healthWatchMs <= 0
      ? { skipped: true, reason: "health watch disabled" }
      : await prepareCommsWatch(
          options.comms,
          options.healthConnectTimeoutMs ?? DEFAULT_HEALTH_CONNECT_TIMEOUT_MS,
        );

  // Legacy/manual snapshots may still carry credentials; never send them to Node-RED.
  const targetFlows = restoreFlows;
  let revAfter: string;
  try {
    const post = await client.postFlows({
      flows: targetFlows,
      rev: current.rev,
      deploymentType: "flows",
    });
    revAfter = post.rev;
    store.recordRevAfter(safety.id, revAfter);
  } catch (error) {
    if (error instanceof McpError) {
      throw new McpError(error.code, `rollback to ${target.metadata.id} failed: ${error.message}`, {
        ...(error.details ?? {}),
        snapshot_id: safety.id,
        restored_snapshot_id: target.metadata.id,
        rev_before: current.rev,
        rollback: { tool: "rollback", args: { snapshot_id: safety.id } },
      });
    }
    throw error;
  }

  try {
    await client.getRuntimeState();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new McpError(
      "ERR_POST_DEPLOY_ERRORS",
      `rollback to ${target.metadata.id} post-restore verification failed: ${detail}`,
      {
        snapshot_id: safety.id,
        restored_snapshot_id: target.metadata.id,
        rev_before: current.rev,
        rev_after: revAfter,
        rollback: { tool: "rollback", args: { snapshot_id: safety.id } },
      },
    );
  }

  const healthWatch =
    "skipped" in watch
      ? { skipped: true, reason: watch.reason }
      : await watchCommsHealth({
          comms: watch.comms,
          cursor: watch.cursor,
          touched,
          windowMs: healthWatchMs,
          pollIntervalMs: options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS,
          now,
          sleep,
          onError: async (hits) =>
            new McpError(
              "ERR_POST_DEPLOY_ERRORS",
              `rollback to ${target.metadata.id} applied but post-restore health watch saw ${hits.length} error event(s) on touched nodes`,
              {
                snapshot_id: safety.id,
                restored_snapshot_id: target.metadata.id,
                rev_before: current.rev,
                rev_after: revAfter,
                errors: hits.slice(0, MAX_ERROR_PAYLOADS),
                rollback: { tool: "rollback", args: { snapshot_id: safety.id } },
              },
            ),
        });

  return {
    snapshot_id: safety.id,
    restored_snapshot_id: target.metadata.id,
    rev_before: current.rev,
    rev_after: revAfter,
    approval: {
      backend: options.backend.kind,
      status: "approved",
      ...(approvedTicket.chit_request_id !== undefined
        ? { chit_request_id: approvedTicket.chit_request_id }
        : {}),
    },
    health_watch: healthWatch,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
