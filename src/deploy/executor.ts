import type { CommsEvent } from "../comms/buffer.js";
import type { CommsState } from "../comms/client.js";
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
import type { DeployHealthWatch, Executor, ExecutorContext, ExecutorResult } from "./state.js";

const DEFAULT_HEALTH_WATCH_MS = 30_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 250;
const DEFAULT_HEALTH_CONNECT_TIMEOUT_MS = 1_000;
const MAX_ERROR_PAYLOADS = 20;

const ERROR_MSG_PATTERN = /error|exception|uncaught|failed/i;
const STATUS_ERROR_PATTERN = /error|fail/i;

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function serializeMsg(msg: unknown): string {
  if (typeof msg === "string") return msg;
  if (msg === undefined) return "";
  try {
    return JSON.stringify(msg) ?? "";
  } catch {
    return String(msg);
  }
}

function eventNodeId(event: CommsEvent): string | undefined {
  if (event.category === "debug" && typeof event.data.id === "string" && event.data.id !== "") {
    return event.data.id;
  }
  const prefix = `${event.category}/`;
  if (event.topic.startsWith(prefix)) {
    const suffix = event.topic.slice(prefix.length);
    if (suffix !== "") return suffix;
  }
  return undefined;
}

function debugEventMatchesError(event: CommsEvent): boolean {
  const { data } = event;
  if (typeof data.level === "number" && data.level >= 40) return true;
  if (typeof data.level === "string") {
    const level = data.level.toLowerCase();
    if (level === "error" || level === "fatal") return true;
  }
  return ERROR_MSG_PATTERN.test(serializeMsg(data.msg));
}

function statusEventMatchesError(event: CommsEvent): boolean {
  return typeof event.data.text === "string" && STATUS_ERROR_PATTERN.test(event.data.text);
}

// shortcut: post-deploy health trip is threshold-1 keyword/level matching on touched-node
// debug/status events, not a structured Node-RED error taxonomy; #31/M5 can refine.
function matchingEvents(events: CommsEvent[], touched: Set<string>): CommsEvent[] {
  const hits: CommsEvent[] = [];
  for (const event of events) {
    if (event.category !== "debug" && event.category !== "status") continue;
    const nodeId = eventNodeId(event);
    if (nodeId === undefined || !touched.has(nodeId)) continue;
    const matches =
      event.category === "debug" ? debugEventMatchesError(event) : statusEventMatchesError(event);
    if (matches) hits.push(event);
  }
  return hits;
}

type PreparedWatch = { comms: CommsClientLike; cursor: number } | { skipped: true; reason: string };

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
        : await this.prepareWatch();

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

  private async prepareWatch(): Promise<PreparedWatch> {
    if (this.commsSource === undefined) return { skipped: true, reason: "comms client not configured" };

    let comms: CommsClientLike;
    try {
      comms = typeof this.commsSource === "function" ? this.commsSource() : this.commsSource;
    } catch (error) {
      return { skipped: true, reason: `comms unavailable: ${errorMessage(error)}` };
    }

    const stateNow = (): CommsState => comms.state;
    try {
      comms.start();
      if (stateNow() !== "connected") {
        const connected = await comms.waitForConnected(this.healthConnectTimeoutMs);
        if (!connected || stateNow() !== "connected") {
          return { skipped: true, reason: `comms not connected (state: ${stateNow()})` };
        }
      }
    } catch (error) {
      return { skipped: true, reason: `comms connect failed: ${errorMessage(error)}` };
    }

    return { comms, cursor: comms.buffer.nextSeq() };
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
    const startedAt = this.now();
    const deadline = startedAt + this.healthWatchMs;

    for (;;) {
      const hits = matchingEvents(args.comms.buffer.snapshotSince(args.cursor), args.touched);
      if (hits.length >= 1) {
        throw new McpError(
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
      }
      const current = this.now();
      if (current >= deadline) break;
      const waitMs = Math.max(1, Math.min(this.healthPollIntervalMs, deadline - current));
      await this.sleep(waitMs);
    }

    return { skipped: false, watched_ms: Math.max(0, this.now() - startedAt) };
  }
}
