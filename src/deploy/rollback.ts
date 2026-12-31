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

async function waitForApproval(
  options: RollbackOptions,
  backend: ApprovalBackend,
  request: ApprovalRequest,
  restoredSnapshotId: string,
): Promise<ApprovalTicket> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_APPROVAL_POLL_INTERVAL_MS;
  const timeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const deadline = now() + timeoutMs;

  let ticket = await backend.requestApproval(request);
  if (ticket.status === "approved") return ticket;
  if (ticket.status === "denied" || ticket.status === "expired") {
    throw approvalDenied(backend, ticket, restoredSnapshotId);
  }

  for (;;) {
    const decision = await backend.pollApproval(request, ticket);
    if (decision.chit_request_id !== undefined) {
      ticket = { ...ticket, chit_request_id: decision.chit_request_id };
    }
    if (decision.status === "approved") return decision;
    if (decision.status === "denied" || decision.status === "expired") {
      throw approvalDenied(backend, decision, restoredSnapshotId);
    }
    const current = now();
    if (current >= deadline) {
      throw approvalDenied(
        backend,
        ticket,
        restoredSnapshotId,
        `rollback to ${restoredSnapshotId} approval still pending after ${timeoutMs}ms; no restore executed`,
      );
    }
    await sleep(Math.max(1, Math.min(pollIntervalMs, deadline - current)));
  }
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

export async function rollbackFlows(options: RollbackOptions): Promise<RollbackResult> {
  const client = options.client;
  const store = options.snapshotStore;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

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
  };
  const ticket = await waitForApproval(options, options.backend, request, target.metadata.id);

  // Re-fetch right before snapshotting/POSTing so a concurrent deploy cannot be clobbered.
  const current = await client.getFlows();
  if (current.rev !== live.rev) {
    throw new McpError(
      "ERR_STALE_REV",
      `live rev ${current.rev} changed since rollback planning (expected ${live.rev}); no restore executed`,
      {
        restored_snapshot_id: target.metadata.id,
        expected_rev: live.rev,
        live_rev: current.rev,
      },
    );
  }

  const diff = computeDraftDiff(stripCredentialValues(current.flows), restoreFlows, current.rev);
  const diffSummary = `${diff.totals.added} added, ${diff.totals.modified} modified, ${diff.totals.removed} removed`;
  const touched = touchedFromDiff(diff);
  const newlyProtected = protectedTabsOf(current.flows).filter((id) => !protectedTabs.includes(id));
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
      ...(ticket.chit_request_id !== undefined ? { chit_request_id: ticket.chit_request_id } : {}),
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
      ...(ticket.chit_request_id !== undefined ? { chit_request_id: ticket.chit_request_id } : {}),
    },
    health_watch: healthWatch,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
