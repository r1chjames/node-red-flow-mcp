import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CommsRingBuffer, CommsEvent } from "../comms/buffer.js";
import { CommsAuthError, CommsClient, commsUrlFromBaseUrl, type CommsState } from "../comms/client.js";
import { McpError, isMcpError } from "../errors.js";
import { redactSecrets } from "../sensitive.js";
import type { ServerContext, ToolRegistrar } from "../server.js";

export interface CommsClientLike {
  readonly buffer: CommsRingBuffer;
  readonly state: CommsState;
  readonly lastError?: Error;
  readonly authError?: CommsAuthError;
  start(): void;
  stop(): void;
  waitForConnected(timeoutMs: number): Promise<boolean>;
}

export interface CommsToolsOptions {
  /** Override the shared comms client (tests); defaults to the module singleton. */
  client?: CommsClientLike;
  /** Max time to wait for the WS connection before failing. */
  waitTimeoutMs?: number;
}

export class CommsUnavailableError extends Error {
  readonly state: CommsState;

  constructor(state: CommsState, message: string) {
    super(message);
    this.name = "CommsUnavailableError";
    this.state = state;
  }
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

function ok(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

async function invoke(
  getClient: () => CommsClientLike,
  action: (client: CommsClientLike) => Promise<unknown>,
): Promise<CallToolResult> {
  let client: CommsClientLike | undefined;
  try {
    client = getClient();
    return ok(await action(client));
  } catch (error) {
    if (isMcpError(error)) return errorResult(error.toJSON());
    const statePayload = client !== undefined ? { state: client.state } : {};
    if (error instanceof CommsAuthError) {
      return errorResult({
        upstream: true,
        auth_failed: true,
        ...statePayload,
        message: error.message,
      });
    }
    if (error instanceof CommsUnavailableError) {
      return errorResult({
        upstream: true,
        method: "WS",
        path: "/comms",
        ...statePayload,
        message: error.message,
      });
    }
    if (error instanceof Error) {
      return errorResult({ upstream: true, ...statePayload, message: error.message });
    }
    return errorResult({ upstream: true, ...statePayload, message: String(error) });
  }
}

function readTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape);
  registrar.registerTool({
    name,
    description,
    tier: "read",
    inputSchema: shape,
    handler: (rawArgs: Record<string, unknown>) => {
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
      return handler(parsed.data);
    },
  });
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

const LEVEL_BY_NUMBER: Record<number, string> = { 1: "error", 2: "warn", 3: "info" };

function normalizeLevel(raw: unknown): string {
  if (typeof raw === "number" && LEVEL_BY_NUMBER[raw] !== undefined) return LEVEL_BY_NUMBER[raw];
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    if (lower === "warning") return "warn";
    if (lower === "debug") return "info";
    return lower;
  }
  return "info";
}

function eventLevel(data: Record<string, unknown>): string {
  if (data.level !== undefined) return normalizeLevel(data.level);
  const msg = data.msg;
  if (msg !== null && typeof msg === "object" && !Array.isArray(msg)) {
    const nested = (msg as Record<string, unknown>).level;
    if (nested !== undefined) return normalizeLevel(nested);
  }
  return "info";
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

function statusEventView(id: string, event: CommsEvent): Record<string, unknown> {
  const { data } = event;
  const view = {
    id,
    ...(typeof data.z === "string" ? { flow: data.z } : {}),
    status: data.status,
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
      return invoke(getClient, async (client) => {
        await ensureConnected(client, waitTimeoutMs);
        const nowMs = Date.now();
        const sinceMs = args.since !== undefined ? parseSince(args.since, nowMs) : undefined;
        const wantedLevel =
          args.level !== undefined
            ? typeof args.level === "number"
              ? LEVEL_BY_NUMBER[args.level]
              : normalizeLevel(args.level)
            : undefined;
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
          events,
        };
      });
    },
  );

  readTool(
    registrar,
    "get_status",
    "Get latest buffered Node-RED /comms status per node id (one entry per id, last event wins; sorted by id). Filter by flow (tab id z). Returns statuses plus dropped count.",
    {
      flow: z.string().min(1).optional().describe("flow/tab id (z)"),
    },
    (args) => {
      return invoke(getClient, async (client) => {
        await ensureConnected(client, waitTimeoutMs);
        const latest = new Map<string, Record<string, unknown>>();
        for (const event of client.buffer.snapshot("status")) {
          const id = event.data.id;
          if (typeof id !== "string" || id === "") continue;
          if (args.flow !== undefined && event.data.z !== args.flow) continue;
          latest.set(id, statusEventView(id, event));
        }
        const statuses = [...latest.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, view]) => view);
        return {
          connected: true,
          count: statuses.length,
          dropped: client.buffer.stats().categories.status.dropped,
          statuses,
        };
      });
    },
  );
}
