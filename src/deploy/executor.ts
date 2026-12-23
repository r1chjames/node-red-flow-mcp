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
import type { DeployHealthWatch, Executor, ExecutorContext, ExecutorResult } from "./state.js";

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
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: NodeRedDeployExecutorOptions) {
    this.client = options.client;
    this.snapshotStoreSource = options.snapshotStore;
    if (options.comms !== undefined) this.commsSource = options.comms;
    this.healthWatchMs = options.healthWatchMs ?? DEFAULT_HEALTH_WATCH_MS;
    this.healthPollIntervalMs = options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
    this.healthConnectTimeoutMs = options.healthConnectTimeoutMs ?? DEFAULT_HEALTH_CONNECT_TIMEOUT_MS;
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
    try {
      await this.client.getRuntimeState();
    } catch (error) {
      throw new McpError(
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
    }

    const healthWatch =
      "skipped" in watch
        ? { skipped: true, reason: watch.reason }
        : await this.watchHealth({
            deployId: deploy.deploy_id,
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
      onError: (hits) =>
        new McpError(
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
        ),
    });
  }
}
