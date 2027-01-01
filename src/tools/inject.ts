import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CommsEvent } from "../comms/buffer.js";
import { protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import type { DeployExecutorClient } from "../deploy/executor.js";
import { prepareCommsWatch, type PreparedWatch } from "../deploy/health.js";
import type { PendingApprovalStore } from "../deploy/approvals.js";
import { rollbackFlows } from "../deploy/rollback.js";
import { approvalBackendFromEnv, type ApprovalBackend } from "../deploy/state.js";
import { McpError } from "../errors.js";
import { SnapshotStore } from "../snapshots/store.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import type { Tier } from "../tiers.js";
import { isProtectedTab } from "../validate/blast.js";
import { getSharedCommsClient, type CommsClientLike } from "./comms.js";
import { clientFromEnv, invoke } from "./inspect.js";

export interface InjectToolsOptions {
  /** Node-RED client for trigger_inject and rollback (tests); defaults to NODERED_URL/NODERED_TOKEN. */
  client?: DeployExecutorClient & InjectClient;
  /** Snapshot store for rollback; defaults to a SnapshotStore from SNAPSHOT_REPO_PATH. */
  snapshotStore?: SnapshotStore | (() => SnapshotStore);
  /** Approval backend for rollback; defaults to approvalBackendFromEnv(). */
  backend?: ApprovalBackend;
  /** Persisted pending rollback approvals; defaults to the shared store. */
  pendingStore?: PendingApprovalStore;
  /** /comms client for event capture / rollback health watch; defaults to the shared comms client. */
  comms?: CommsClientLike | (() => CommsClientLike);
  /** Protected tab ids; defaults to the #31 env/file allowlist. */
  protectedFlows?: () => Set<string>;
  healthWatchMs?: number;
  healthPollIntervalMs?: number;
  healthConnectTimeoutMs?: number;
  approvalTimeoutMs?: number;
  pollIntervalMs?: number;
  /** trigger_inject /comms capture window in ms; defaults to 250, 0 disables. */
  eventWindowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The trigger_inject operations needed from the Node-RED client. */
export interface InjectClient {
  getFlows(): Promise<{
    rev: string;
    flows: Array<{ id: string; type: string; z?: string; [key: string]: unknown }>;
  }>;
  inject(id: string, payload?: Record<string, unknown>): Promise<void>;
}

const DEFAULT_EVENT_WINDOW_MS = 250;
const DEFAULT_EVENT_CONNECT_TIMEOUT_MS = 1_000;
const MAX_CAPTURED_EVENTS = 50;

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function tieredTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  tier: Tier,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, context: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape).strict();
  registrar.registerTool({
    name,
    description,
    tier,
    inputSchema: shape,
    handler: (rawArgs: Record<string, unknown>, context: ServerContext) => {
      const parsed = schema.safeParse(rawArgs);
      if (!parsed.success) {
        return Promise.resolve(
          errorResult({
            code: "ERR_SCHEMA_VALIDATION",
            tool: name,
            message: `invalid arguments for tool "${name}"`,
            issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
          }),
        );
      }
      return handler(parsed.data, context);
    },
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function eventView(event: CommsEvent): Record<string, unknown> {
  return {
    category: event.category,
    topic: event.topic,
    timestamp: new Date(event.timestamp).toISOString(),
    data: event.data,
  };
}

export function registerInjectTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: InjectToolsOptions = {},
): void {
  const protectedFlows = options.protectedFlows ?? (() => protectedFlowsFromEnv());
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const getClient = (): DeployExecutorClient & InjectClient => options.client ?? clientFromEnv();
  const getCommsSource = (): CommsClientLike | (() => CommsClientLike) =>
    options.comms ?? (() => getSharedCommsClient());

  tieredTool(
    registrar,
    "stage",
    "trigger_inject",
    "Fire an inject node via POST /inject/:id with an optional payload override and return /comms events captured in a short window. Refused with ERR_PROTECTED_FLOW on protected tabs.",
    {
      id: z.string().min(1).describe("inject node id"),
      payload: z.unknown().optional().describe("optional key/value payload override forwarded to the inject"),
    },
    (args) =>
      invoke(async () => {
        const client = getClient();
        const { flows } = await client.getFlows();
        const node = flows.find((candidate) => candidate.id === args.id);
        if (!node) {
          throw new McpError("ERR_CONFIG_REF_MISSING", `inject node ${args.id} not found in live flows`, {
            node_id: args.id,
          });
        }
        if (node.type !== "inject") {
          throw new McpError(
            "ERR_SCHEMA_VALIDATION",
            `node ${args.id} is type "${node.type}", expected "inject"`,
            { node_id: args.id, type: node.type },
          );
        }
        const flowId = typeof node.z === "string" ? node.z : "";
        const parent = flows.find(
          (candidate) =>
            candidate.id === flowId && (candidate.type === "tab" || candidate.type === "subflow"),
        );
        if (!parent) {
          throw new McpError(
            "ERR_SCHEMA_VALIDATION",
            `inject node ${args.id} is not on a known tab or subflow`,
            { node_id: args.id, flow_id: flowId },
          );
        }
        const protectedOptions = { protectedFlows: protectedFlows() };
        if (isProtectedTab(parent, protectedOptions)) {
          const label = typeof parent.label === "string" ? parent.label : flowId;
          throw new McpError(
            "ERR_PROTECTED_FLOW",
            `inject node ${args.id} is on protected flow "${label}"; trigger_inject refused at stage tier`,
            { node_id: args.id, flow_id: flowId, label },
          );
        }
        if (parent.type === "subflow") {
          const instanceType = `subflow:${parent.id}`;
          for (const instance of flows) {
            if (instance.type !== instanceType || typeof instance.z !== "string") continue;
            const tab = flows.find((candidate) => candidate.id === instance.z && candidate.type === "tab");
            if (!tab || !isProtectedTab(tab, protectedOptions)) continue;
            const label = typeof tab.label === "string" ? tab.label : tab.id;
            throw new McpError(
              "ERR_PROTECTED_FLOW",
              `inject node ${args.id} is in subflow "${parent.id}" instanced on protected flow "${label}" (${tab.id}); trigger_inject refused at stage tier`,
              {
                node_id: args.id,
                flow_id: tab.id,
                subflow_id: parent.id,
                instance_id: instance.id,
                label,
              },
            );
          }
        }
        if (args.payload !== undefined && !isPlainRecord(args.payload)) {
          throw new McpError("ERR_SCHEMA_VALIDATION", "trigger_inject payload must be a JSON object", {
            node_id: args.id,
          });
        }

        const windowMs = options.eventWindowMs ?? DEFAULT_EVENT_WINDOW_MS;
        const watch: PreparedWatch =
          windowMs <= 0
            ? { skipped: true, reason: "event window disabled" }
            : await prepareCommsWatch(
                getCommsSource(),
                options.healthConnectTimeoutMs ?? DEFAULT_EVENT_CONNECT_TIMEOUT_MS,
              );

        await client.inject(args.id, args.payload);
        let captured: Record<string, unknown>;
        if ("skipped" in watch) {
          captured = { skipped: true, reason: watch.reason, count: 0, events: [] };
        } else {
          await sleep(windowMs);
          const events = watch.comms.buffer
            .snapshotSince(watch.cursor)
            .slice(0, MAX_CAPTURED_EVENTS)
            .map(eventView);
          captured = { skipped: false, window_ms: windowMs, count: events.length, events };
        }

        return {
          injected: true,
          node_id: args.id,
          flow_id: flowId,
          payload_overridden: args.payload !== undefined,
          captured,
        };
      }),
  );

  tieredTool(
    registrar,
    "deploy",
    "rollback",
    'Restore a prior git snapshot of flows (default: latest deploy snapshot), snapshotting current live flows first, using the live rev and a full flows deployment, then verifying runtime state and watching /comms. When approval is still pending at the timeout it returns {status:"pending", request_id, approval} with nothing changed; call again with the same arguments plus request_id to resume the same approval request.',
    {
      snapshot_id: z
        .string()
        .min(1)
        .optional()
        .describe("snapshot id to restore; defaults to the latest deploy snapshot"),
      acknowledge_changes: z
        .boolean()
        .optional()
        .describe("confirm overwriting flows changed in the editor since the target deploy's recorded rev"),
      note: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe(
          'caller note recorded with the approval; a rollback touching a protected flow must include "protected"',
        ),
      request_id: z
        .string()
        .min(1)
        .optional()
        .describe("resume a pending rollback approval request returned by an earlier call"),
    },
    (args, context) =>
      invoke(async () =>
        rollbackFlows({
          client: getClient(),
          snapshotStore:
            typeof options.snapshotStore === "function"
              ? options.snapshotStore()
              : (options.snapshotStore ?? new SnapshotStore()),
          backend: options.backend ?? approvalBackendFromEnv(),
          caller: context.identity.client,
          protectedFlows,
          ...(args.snapshot_id !== undefined ? { snapshotId: args.snapshot_id } : {}),
          ...(args.acknowledge_changes !== undefined ? { acknowledgeChanges: args.acknowledge_changes } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.request_id !== undefined ? { requestId: args.request_id } : {}),
          ...(options.pendingStore !== undefined ? { pendingStore: options.pendingStore } : {}),
          comms: getCommsSource(),
          ...(options.healthWatchMs !== undefined ? { healthWatchMs: options.healthWatchMs } : {}),
          ...(options.healthPollIntervalMs !== undefined
            ? { healthPollIntervalMs: options.healthPollIntervalMs }
            : {}),
          ...(options.healthConnectTimeoutMs !== undefined
            ? { healthConnectTimeoutMs: options.healthConnectTimeoutMs }
            : {}),
          ...(options.approvalTimeoutMs !== undefined
            ? { approvalTimeoutMs: options.approvalTimeoutMs }
            : {}),
          ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
          now,
          sleep,
        }),
      ),
  );
}
