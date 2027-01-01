import { computeDraftDiff, stripCredentialValues } from "../diff/diff.js";
import { McpError } from "../errors.js";
import type {
  FlowsResponse,
  PostFlowsRequest,
  PostFlowsResult,
  RuntimeStateResponse,
} from "../nodered/types.js";
import type { SnapshotStore } from "../snapshots/store.js";
import type { CommsClientLike } from "../tools/comms.js";
import {
  errorMessage,
  MAX_ERROR_PAYLOADS,
  prepareCommsWatch,
  watchCommsHealth,
  type PreparedWatch,
} from "./health.js";
import { autoRollbackPolicyFromEnv, evaluateAutoRollback, type AutoRollbackDecision } from "./policy.js";
import type { AutoRollbackPolicyConfig } from "./policy.js";
import type { RollbackResult } from "./rollback.js";
import { approvalBackendFromEnv } from "./state.js";
import type {
  ApprovalBackend,
  DeployHealthWatch,
  Executor,
  ExecutorContext,
  ExecutorResult,
} from "./state.js";

const DEFAULT_HEALTH_WATCH_MS = 30_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 250;
const DEFAULT_HEALTH_CONNECT_TIMEOUT_MS = 1_000;

/** The Node-RED operations the deploy executor needs; NodeRedClient satisfies this structurally. */
export interface DeployExecutorClient {
  getFlows(): Promise<FlowsResponse>;
  postFlows(input: PostFlowsRequest): Promise<PostFlowsResult>;
  getRuntimeState(): Promise<RuntimeStateResponse>;
}

export interface NodeRedDeployExecutorOptions {
  client: DeployExecutorClient;
  snapshotStore: SnapshotStore | (() => SnapshotStore);
  comms?: CommsClientLike | (() => CommsClientLike);
  healthWatchMs?: number;
  healthPollIntervalMs?: number;
  healthConnectTimeoutMs?: number;
  /** Approval backend for the wired auto-rollback restore (#75); defaults to approvalBackendFromEnv(). */
  backend?: ApprovalBackend;
  /** Caller for the wired auto-rollback restore; defaults to the deploy owner. */
  caller?: string;
  /** Protected tab ids/labels for the wired auto-rollback restore; defaults to the #31 allowlist. */
  protectedFlows?: () => Set<string>;
  /** Override the wired auto-rollback config (tests); defaults to autoRollbackPolicyFromEnv(). */
  autoRollback?: AutoRollbackPolicyConfig;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class NodeRedDeployExecutor implements Executor {
  private readonly client: DeployExecutorClient;
  private readonly snapshotStoreSource: SnapshotStore | (() => SnapshotStore);
  private readonly commsSource?: CommsClientLike | (() => CommsClientLike);
  private readonly healthWatchMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly healthConnectTimeoutMs: number;
  /** Approval backend for the wired auto-rollback restore (#75); defaults to approvalBackendFromEnv(). */
  private readonly backendSource?: () => ApprovalBackend;
  /** Caller for the wired auto-rollback restore; defaults to the deploy owner. */
  private readonly caller?: string;
  /** Protected tab ids/labels for the wired auto-rollback restore; defaults to the #31 allowlist. */
  private readonly protectedFlows?: () => Set<string>;
  /** Override the wired auto-rollback config (tests); defaults to autoRollbackPolicyFromEnv(). */
  private readonly autoRollbackConfig?: AutoRollbackPolicyConfig;
  /** Executed auto-rollback result (auto mode), attached to the raised deploy error. */
  private autoRollbackResult: RollbackResult | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: NodeRedDeployExecutorOptions) {
    this.client = options.client;
    this.snapshotStoreSource = options.snapshotStore;
    if (options.comms !== undefined) this.commsSource = options.comms;
    this.healthWatchMs = options.healthWatchMs ?? DEFAULT_HEALTH_WATCH_MS;
    this.healthPollIntervalMs = options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
    this.healthConnectTimeoutMs = options.healthConnectTimeoutMs ?? DEFAULT_HEALTH_CONNECT_TIMEOUT_MS;
    if (options.backend !== undefined) this.backendSource = () => options.backend as ApprovalBackend;
    if (options.caller !== undefined) this.caller = options.caller;
    if (options.protectedFlows !== undefined) this.protectedFlows = options.protectedFlows;
    if (options.autoRollback !== undefined) this.autoRollbackConfig = options.autoRollback;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async execute(context: ExecutorContext): Promise<ExecutorResult> {
    const { deploy, draft } = context;
    const live = await this.client.getFlows();
    if (live.rev !== deploy.base_rev) {
      throw new McpError(
        "ERR_STALE_REV",
        `live rev ${live.rev} differs from deploy base_rev ${deploy.base_rev}; re-validate and draft_deploy again`,
        { deploy_id: deploy.deploy_id, base_rev: deploy.base_rev, live_rev: live.rev },
      );
    }

    const diff = computeDraftDiff(live.flows, draft.flows, deploy.base_rev);
    const diffSummary = `${diff.totals.added} added, ${diff.totals.modified} modified, ${diff.totals.removed} removed`;
    const touched = new Set<string>();
    for (const flow of diff.flows) {
      for (const node of flow.added) touched.add(node.id);
      for (const node of flow.modified) touched.add(node.id);
    }

    const store =
      typeof this.snapshotStoreSource === "function" ? this.snapshotStoreSource() : this.snapshotStoreSource;
    const snapshot = store.commitSnapshot({
      flows: stripCredentialValues(live.flows),
      metadata: {
        caller: deploy.owner,
        tier: "deploy",
        note: deploy.note ?? `deploy ${deploy.deploy_id}`,
        diff_summary: diffSummary,
        deployment_type: deploy.deployment_type,
        rev_before: live.rev,
        ...(deploy.chit_request_id !== undefined ? { chit_request_id: deploy.chit_request_id } : {}),
      },
    });
    const snapshotId = snapshot.id;

    // Capture the comms cursor before POST so events emitted during the deploy still trip.
    const watch: PreparedWatch =
      this.healthWatchMs <= 0
        ? { skipped: true, reason: "health watch disabled" }
        : await prepareCommsWatch(this.commsSource, this.healthConnectTimeoutMs);

    let post: PostFlowsResult;
    try {
      post = await this.client.postFlows({
        flows: draft.flows,
        rev: live.rev,
        deploymentType: deploy.deployment_type,
      });
    } catch (error) {
      if (error instanceof McpError) {
        throw new McpError(error.code, error.message, {
          ...(error.details ?? {}),
          deploy_id: deploy.deploy_id,
          snapshot_id: snapshotId,
        });
      }
      throw error;
    }

    const revAfter = post.rev;
    store.recordRevAfter(snapshotId, revAfter);
    try {
      await this.client.getRuntimeState();
    } catch (error) {
      const raised = new McpError(
        "ERR_POST_DEPLOY_ERRORS",
        `deploy ${deploy.deploy_id} post-deploy verification failed: ${errorMessage(error)}`,
        {
          deploy_id: deploy.deploy_id,
          snapshot_id: snapshotId,
          rev_before: live.rev,
          rev_after: revAfter,
          rollback: { tool: "rollback", args: { snapshot_id: snapshotId } },
        },
      );
      await this.evaluatePostDeployErrors({
        deployId: deploy.deploy_id,
        owner: deploy.owner,
        touched,
        snapshotId,
        revBefore: live.rev,
        revAfter,
        errorCount: 1,
      });
      if (this.autoRollbackResult !== undefined) {
        raised.attachDetails({ auto_rollback: this.autoRollbackResult });
      }
      throw raised;
    }

    const healthWatch =
      "skipped" in watch
        ? { skipped: true, reason: watch.reason }
        : await this.watchHealth({
            deployId: deploy.deploy_id,
            owner: deploy.owner,
            touched,
            snapshotId,
            revBefore: live.rev,
            revAfter,
            comms: watch.comms,
            cursor: watch.cursor,
          });
    return { snapshot_id: snapshotId, rev_after: revAfter, health_watch: healthWatch };
  }

  private async watchHealth(args: {
    deployId: string;
    owner: string;
    touched: Set<string>;
    snapshotId: string;
    revBefore: string;
    revAfter: string;
    comms: CommsClientLike;
    cursor: number;
  }): Promise<DeployHealthWatch> {
    return watchCommsHealth({
      comms: args.comms,
      cursor: args.cursor,
      touched: args.touched,
      windowMs: this.healthWatchMs,
      pollIntervalMs: this.healthPollIntervalMs,
      now: this.now,
      sleep: this.sleep,
      onError: async (hits) => {
        const raised = new McpError(
          "ERR_POST_DEPLOY_ERRORS",
          `deploy ${args.deployId} applied but post-deploy health watch saw ${hits.length} error event(s) on touched nodes`,
          {
            deploy_id: args.deployId,
            snapshot_id: args.snapshotId,
            rev_before: args.revBefore,
            rev_after: args.revAfter,
            errors: hits.slice(0, MAX_ERROR_PAYLOADS),
            rollback: { tool: "rollback", args: { snapshot_id: args.snapshotId } },
          },
        );
        await this.evaluatePostDeployErrors({
          deployId: args.deployId,
          owner: args.owner,
          touched: args.touched,
          snapshotId: args.snapshotId,
          revBefore: args.revBefore,
          revAfter: args.revAfter,
          errorCount: hits.length,
        });
        if (this.autoRollbackResult !== undefined) {
          raised.attachDetails({ auto_rollback: this.autoRollbackResult });
        }
        return raised;
      },
    });
  }

  /** Issue #75: consult the auto-rollback policy on a post-deploy error spike.
   *
   * - off/propose: the raised ERR_POST_DEPLOY_ERRORS keeps its rollback offer unchanged.
   * - auto + tripped: execute rollbackFlows through the policy before the error propagates;
   *   the policy snapshots the current live flows first (invariant 4) and refuses protected
   *   flows unless the note flags "protected". A policy throw (invalid config) replaces the
   *   deploy error; a successful restore is attached to the deploy error as `auto_rollback`.
   * `errorCount` is the spike size: a runtime verification failure counts as one error;
   * the health-watch spike counts its matching error events.
   */
  private async evaluatePostDeployErrors(args: {
    deployId: string;
    owner: string;
    touched: Set<string>;
    snapshotId: string;
    revBefore: string;
    revAfter: string;
    errorCount: number;
  }): Promise<void> {
    // Reset per spike: a later non-executing policy must not attach a stale restore.
    this.autoRollbackResult = undefined;
    const config = this.autoRollbackConfig ?? autoRollbackPolicyFromEnv();
    const store =
      typeof this.snapshotStoreSource === "function" ? this.snapshotStoreSource() : this.snapshotStoreSource;
    const decision = (await evaluateAutoRollback(
      {
        client: this.client,
        snapshotStore: store,
        backend: this.backendSource?.() ?? approvalBackendFromEnv(),
        caller: this.caller ?? args.owner,
        protectedFlows: this.protectedFlows,
        errors: args.errorCount,
        deployId: args.deployId,
        snapshotId: args.snapshotId,
        revBefore: args.revBefore,
        revAfter: args.revAfter,
      },
      config,
    )) as AutoRollbackDecision;
    if (decision.result !== undefined) {
      // Attach the restore outcome (auto mode) to the deploy error so the agent sees it.
      // The original ERR_POST_DEPLOY_ERRORS is rethrown unchanged below.
      this.autoRollbackResult = decision.result;
    }
  }
}
