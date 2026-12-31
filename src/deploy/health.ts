import type { CommsEvent } from "../comms/buffer.js";
import type { CommsState } from "../comms/client.js";
import { McpError } from "../errors.js";
import { shutdown, type ShutdownGate } from "../shutdown.js";
import type { CommsClientLike } from "../tools/comms.js";
import type { DeployHealthWatch } from "./state.js";

const DEFAULT_HEALTH_POLL_INTERVAL_MS = 250;
const DEFAULT_HEALTH_CONNECT_TIMEOUT_MS = 1_000;
export const MAX_ERROR_PAYLOADS = 20;

const ERROR_MSG_PATTERN = /error|exception|uncaught|failed/i;
const STATUS_ERROR_PATTERN = /error|fail/i;

export function errorMessage(error: unknown): string {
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
export function matchingEvents(events: CommsEvent[], touched: Set<string>): CommsEvent[] {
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

export type PreparedWatch = { comms: CommsClientLike; cursor: number } | { skipped: true; reason: string };

export async function prepareCommsWatch(
  commsSource: CommsClientLike | (() => CommsClientLike) | undefined,
  connectTimeoutMs: number = DEFAULT_HEALTH_CONNECT_TIMEOUT_MS,
): Promise<PreparedWatch> {
  if (commsSource === undefined) return { skipped: true, reason: "comms client not configured" };

  let comms: CommsClientLike;
  try {
    comms = typeof commsSource === "function" ? commsSource() : commsSource;
  } catch (error) {
    return { skipped: true, reason: `comms unavailable: ${errorMessage(error)}` };
  }

  const stateNow = (): CommsState => comms.state;
  try {
    comms.start();
    if (stateNow() !== "connected") {
      const connected = await comms.waitForConnected(connectTimeoutMs);
      if (!connected || stateNow() !== "connected") {
        return { skipped: true, reason: `comms not connected (state: ${stateNow()})` };
      }
    }
  } catch (error) {
    return { skipped: true, reason: `comms connect failed: ${errorMessage(error)}` };
  }

  return { comms, cursor: comms.buffer.nextSeq() };
}

export async function watchCommsHealth(args: {
  comms: CommsClientLike;
  cursor: number;
  touched: Set<string>;
  windowMs: number;
  pollIntervalMs?: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  onError: (hits: CommsEvent[]) => Promise<McpError>;
  gate?: ShutdownGate;
}): Promise<DeployHealthWatch> {
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
  const startedAt = args.now();
  const deadline = startedAt + args.windowMs;
  const gate = args.gate ?? shutdown;

  for (;;) {
    const hits = matchingEvents(args.comms.buffer.snapshotSince(args.cursor), args.touched);
    if (hits.length >= 1) throw await args.onError(hits);
    const current = args.now();
    if (current >= deadline) break;
    if (gate.shuttingDown) {
      return { skipped: true, reason: "shutdown ended the health watch before the window completed" };
    }
    const waitMs = Math.max(1, Math.min(pollIntervalMs, deadline - current));
    await args.sleep(waitMs);
  }

  return { skipped: false, watched_ms: Math.max(0, args.now() - startedAt) };
}
