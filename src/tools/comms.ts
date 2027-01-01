import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { statusNodeId, type CommsRingBuffer, type CommsEvent } from "../comms/buffer.js";
import {
  CommsAuthError,
  CommsClient,
  CommsUnavailableError,
  commsUrlFromBaseUrl,
  type CommsState,
} from "../comms/client.js";
import { McpError } from "../errors.js";
import type { NodeRedClient } from "../nodered/client.js";
import { redactSecrets } from "../sensitive.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { clientFromEnv } from "./inspect.js";
import { invoke, readTool } from "./shared.js";

export interface CommsClientLike {
  readonly buffer: CommsRingBuffer;
  readonly state: CommsState;
  readonly lastError?: Error;
  readonly authError?: CommsAuthError;
  readonly malformedFrames?: number;
  start(): void;
  stop(): void;
  waitForConnected(timeoutMs: number): Promise<boolean>;
}

export interface CommsToolsOptions {
  /** Override the shared comms client (tests); defaults to the module singleton. */
  client?: CommsClientLike;
  /** Override the Admin API client (tests); get_status needs it to filter by flow. */
  nodeRed?: Pick<NodeRedClient, "getFlows">;
  /** Max time to wait for the WS connection before failing. */
  waitTimeoutMs?: number;
}

const DEFAULT_NODERED_URL = "http://127.0.0.1:1880";
const DEFAULT_WAIT_TIMEOUT_MS = 1000;

let sharedClient: CommsClientLike | undefined;

export function setSharedCommsClient(client: CommsClientLike | undefined): void {
  if (sharedClient !== undefined && sharedClient !== client) sharedClient.stop();
  sharedClient = client;
}

export function stopSharedCommsClient(): void {
  if (sharedClient !== undefined) {
    sharedClient.stop();
    sharedClient = undefined;
  }
}

/** Mirrors inspect tools: NODERED_TOKEN is required for tool calls (README). */
export function getSharedCommsClient(): CommsClientLike {
  if (sharedClient === undefined) {
    const baseUrl = process.env.NODERED_URL?.trim() || DEFAULT_NODERED_URL;
    const token = process.env.NODERED_TOKEN?.trim();
    if (!token) {
      throw new Error(
        "node-red-flow-mcp: NODERED_TOKEN is not configured; cannot reach the Node-RED /comms WebSocket",
      );
    }
    sharedClient = new CommsClient({ url: commsUrlFromBaseUrl(baseUrl), token });
  }
  return sharedClient;
}

async function invokeComms(
  getClient: () => CommsClientLike,
  action: (client: CommsClientLike) => Promise<unknown>,
): Promise<CallToolResult> {
  let client: CommsClientLike | undefined;
  return invoke(
    async () => {
      client = getClient();
      return action(client);
    },
    {
      upstream: true,
      errorContext: () => (client !== undefined ? { state: client.state } : {}),
    },
  );
}

async function ensureConnected(client: CommsClientLike, timeoutMs: number): Promise<void> {
  const currentState = (): CommsState => client.state;
  if (currentState() === "auth_failed") {
    throw client.authError ?? new CommsAuthError("authentication failed");
  }
  if (currentState() === "idle" || currentState() === "stopped") client.start();
  if (currentState() !== "connected") await client.waitForConnected(timeoutMs);
  const state = currentState();
  if (state === "auth_failed") {
    throw client.authError ?? new CommsAuthError("authentication failed");
  }
  if (state !== "connected") {
    const detail = client.lastError?.message ? `: ${client.lastError.message}` : "";
    throw new CommsUnavailableError(state, `Node-RED /comms is not connected (state: ${state})${detail}`);
  }
}

/** The numbers get_debug accepts for its `level` filter. */
const LEVEL_BY_NUMBER: Record<number, string> = { 1: "error", 2: "warn", 3: "info" };

/** Node-RED log levels: 10 fatal, 20 error, 30 warn. Output of a debug node has no level. */
function eventLevel({ level }: Record<string, unknown>): string {
  if (typeof level !== "number" || level > 30) return "info";
  return level <= 20 ? "error" : "warn";
}

/** Shown when Node-RED sent something this client cannot read, so lost events are visible. */
function malformedView(client: CommsClientLike): { malformed_frames?: number } {
  return client.malformedFrames ? { malformed_frames: client.malformedFrames } : {};
}

function wantedLevelName(raw: string | number): string {
  if (typeof raw === "number") return LEVEL_BY_NUMBER[raw];
  if (raw === "warning") return "warn";
  return raw === "debug" ? "info" : raw;
}

const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

function parseSince(raw: string, nowMs: number): number {
  const trimmed = raw.trim();
  const relative = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(trimmed);
  if (relative) return nowMs - Number(relative[1]) * DURATION_UNITS[relative[2]];
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `Invalid since value "${raw}"`, { since: raw });
  }
  return parsed;
}

function stringProp(data: Record<string, unknown>, key: string): Record<string, string> {
  const value = data[key];
  return typeof value === "string" ? { [key]: value } : {};
}

function debugEventView(event: CommsEvent): Record<string, unknown> {
  const { data } = event;
  const view = {
    timestamp: new Date(event.timestamp).toISOString(),
    topic: event.topic,
    ...stringProp(data, "id"),
    ...stringProp(data, "name"),
    ...(typeof data.z === "string" ? { flow: data.z } : {}),
    level: eventLevel(data),
    ...stringProp(data, "format"),
    ...(data.level !== undefined ? { level_value: data.level } : {}),
    msg: data.msg,
  };
  return redactSecrets(view) as Record<string, unknown>;
}

function statusEventView(event: CommsEvent): Record<string, unknown> {
  const view = {
    id: statusNodeId(event.topic),
    status: event.data,
    timestamp: new Date(event.timestamp).toISOString(),
  };
  return redactSecrets(view) as Record<string, unknown>;
}

export function registerCommsTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: CommsToolsOptions = {},
): void {
  const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const getClient = (): CommsClientLike => options.client ?? getSharedCommsClient();

  readTool(
    registrar,
    "get_debug",
    "Get buffered Node-RED /comms debug events. Filter by since (ISO-8601 timestamp or relative duration like 30s, 5m, 1h; default whole buffer), node (id or name), flow (tab id z), and level (error=1, warn=2, info=3, or name; warning→warn, debug→info).",
    {
      since: z
        .string()
        .min(1)
        .optional()
        .describe("ISO-8601 timestamp or relative duration like 30s, 5m, 1h; default whole buffer"),
      node: z.string().min(1).optional().describe("node id or name"),
      flow: z.string().min(1).optional().describe("flow/tab id (z)"),
      level: z
        .union([z.number().int().min(1).max(3), z.enum(["error", "warn", "warning", "info", "debug"])])
        .optional()
        .describe("severity: 1=error, 2=warn, 3=info, or name (warning→warn, debug→info)"),
    },
    (args) => {
      return invokeComms(getClient, async (client) => {
        await ensureConnected(client, waitTimeoutMs);
        const nowMs = Date.now();
        const sinceMs = args.since !== undefined ? parseSince(args.since, nowMs) : undefined;
        const wantedLevel = args.level !== undefined ? wantedLevelName(args.level) : undefined;
        const events = client.buffer
          .snapshot("debug")
          .filter((event) => {
            if (sinceMs !== undefined && event.timestamp < sinceMs) return false;
            const { data } = event;
            if (args.flow !== undefined && data.z !== args.flow) return false;
            if (args.node !== undefined && data.id !== args.node && data.name !== args.node) return false;
            if (wantedLevel !== undefined && eventLevel(data) !== wantedLevel) return false;
            return true;
          })
          .map(debugEventView);
        return {
          connected: true,
          count: events.length,
          dropped: client.buffer.stats().categories.debug.dropped,
          ...malformedView(client),
          events,
        };
      });
    },
  );

  readTool(
    registrar,
    "get_status",
    "Get the current status badge (text, fill, shape) of every node that has one, sorted by node id. Filter by flow (tab id z). timestamp is when the sidecar received the status, which can be later than when the node set it.",
    {
      flow: z.string().min(1).optional().describe("flow/tab id (z)"),
    },
    (args) => {
      return invokeComms(getClient, async (client) => {
        await ensureConnected(client, waitTimeoutMs);
        let events = client.buffer.currentStatuses();
        if (args.flow !== undefined) {
          // Status events do not say which flow the node is on.
          const { flows } = await (options.nodeRed ?? clientFromEnv()).getFlows();
          const inFlow = new Set(flows.filter((node) => node.z === args.flow).map((node) => node.id));
          events = events.filter((event) => inFlow.has(statusNodeId(event.topic)));
        }
        const statuses = events.map(statusEventView);
        return { connected: true, count: statuses.length, ...malformedView(client), statuses };
      });
    },
  );
}
