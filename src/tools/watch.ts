import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CommsEvent } from "../comms/buffer.js";
import { CommsAuthError, type CommsState } from "../comms/client.js";
import { McpError, isMcpError } from "../errors.js";
import { UpstreamError } from "../nodered/client.js";
import type { FlowsResponse } from "../nodered/types.js";
import { shutdown, type ShutdownGate } from "../shutdown.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { CommsUnavailableError, getSharedCommsClient, type CommsClientLike } from "./comms.js";
import { clientFromEnv } from "./inspect.js";

/** The Node-RED operations needed by the watch tool. */
export interface WatchClient {
  getFlows(): Promise<FlowsResponse>;
  debugToggle(id: string, enable: boolean): Promise<void>;
}

export interface WatchToolsOptions {
  /** Node-RED client for flows and debug toggles (tests); defaults to NODERED_URL/NODERED_TOKEN. */
  client?: WatchClient;
  /** /comms client for event capture (tests); defaults to the shared comms client. */
  comms?: CommsClientLike | (() => CommsClientLike);
  /** Max time to wait for the /comms connection before failing. */
  connectTimeoutMs?: number;
  /** Shutdown gate consulted by the capture window; defaults to the process-wide gate. */
  gate?: ShutdownGate;
  /** Capture window timer; defaults to setTimeout. Tests inject an immediate/rejecting stub. */
  wait?: (ms: number) => Promise<void>;
}

const MAX_WATCH_SECONDS = 60;
const DEFAULT_CONNECT_TIMEOUT_MS = 1_000;

function ok(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

async function invoke(action: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await action());
  } catch (error) {
    if (isMcpError(error)) return errorResult(error.toJSON());
    if (error instanceof CommsAuthError) {
      return errorResult({ upstream: true, auth_failed: true, message: error.message });
    }
    if (error instanceof CommsUnavailableError) {
      return errorResult({
        upstream: true,
        method: "WS",
        path: "/comms",
        state: error.state,
        message: error.message,
      });
    }
    if (error instanceof UpstreamError) {
      return errorResult({
        message: error.message,
        upstream: true,
        status: error.status,
        method: error.method,
        path: error.path,
      });
    }
    if (error instanceof Error) return errorResult({ message: error.message });
    return errorResult({ message: String(error) });
  }
}

function readTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape).strict();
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

function eventView(event: CommsEvent): Record<string, unknown> {
  const { data } = event;
  return {
    timestamp: new Date(event.timestamp).toISOString(),
    topic: event.topic,
    ...(typeof data.id === "string" ? { id: data.id } : {}),
    ...(typeof data.name === "string" ? { name: data.name } : {}),
    ...(typeof data.z === "string" ? { flow: data.z } : {}),
    ...(data.level !== undefined ? { level: data.level } : {}),
    msg: data.msg,
  };
}

export function registerWatchTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: WatchToolsOptions = {},
): void {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const gate = options.gate ?? shutdown;
  const wait = options.wait ?? ((ms: number) => gate.sleep(ms).then(() => undefined));
  const getClient = (): WatchClient => options.client ?? clientFromEnv();
  const getComms = (): CommsClientLike =>
    typeof options.comms === "function" ? options.comms() : (options.comms ?? getSharedCommsClient());

  readTool(
    registrar,
    "watch",
    "Temporarily enable target debug nodes, capture /comms debug events for those nodes for up to 60 seconds, and always restore their prior enabled state.",
    {
      node_ids: z.array(z.string().min(1)).min(1).describe("debug node ids to watch"),
      seconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_WATCH_SECONDS)
        .default(10)
        .describe(`capture window in seconds (1-${MAX_WATCH_SECONDS}, default 10)`),
    },
    (args) =>
      invoke(async () => {
        const client = getClient();
        const { flows } = await client.getFlows();
        const byId = new Map(flows.map((node) => [node.id, node]));
        const ids = [...new Set(args.node_ids)];

        // Validate every target before any toggle so a bad request mutates nothing.
        const targets = ids.map((id) => {
          const node = byId.get(id);
          if (!node) {
            throw new McpError("ERR_SCHEMA_VALIDATION", `debug node ${id} not found in live flows`, {
              node_id: id,
            });
          }
          if (node.type !== "debug") {
            throw new McpError(
              "ERR_SCHEMA_VALIDATION",
              `node ${id} is type "${node.type}", expected "debug"`,
              { node_id: id, type: node.type },
            );
          }
          // Node-RED debug nodes default to enabled when `active` is absent/null; only explicit false is disabled.
          return { id, priorActive: node.active !== false };
        });

        const comms = getComms();
        await ensureConnected(comms, connectTimeoutMs);
        const cursor = comms.buffer.nextSeq();
        const toggled: string[] = [];
        let events: CommsEvent[] = [];
        let interrupted = false;
        let failure: unknown;

        try {
          for (const target of targets) {
            if (target.priorActive) continue;
            // Record before the call so an apply-then-reject failure is still restored.
            toggled.push(target.id);
            await client.debugToggle(target.id, true);
          }
          await wait(args.seconds * 1000);
          interrupted = gate.shuttingDown;
          const watched = new Set(ids);
          events = comms.buffer
            .snapshotSince(cursor)
            .filter(
              (event) =>
                event.category === "debug" && typeof event.data.id === "string" && watched.has(event.data.id),
            );
        } catch (error) {
          failure = error;
        } finally {
          for (const id of toggled) {
            try {
              await client.debugToggle(id, false);
            } catch (error) {
              if (failure === undefined) failure = error;
            }
          }
        }
        if (failure !== undefined) throw failure;

        return {
          connected: true,
          seconds: args.seconds,
          ...(interrupted ? { interrupted_by_shutdown: true } : {}),
          node_ids: ids,
          count: events.length,
          dropped: comms.buffer.stats().categories.debug.dropped,
          events: events.map(eventView),
          restored: {
            nodes: targets.map((target) => ({
              id: target.id,
              prior_active: target.priorActive,
              restored_active: target.priorActive,
              toggled: !target.priorActive,
            })),
            toggled_count: toggled.length,
          },
        };
      }),
  );
}
