import { z } from "zod";
import { McpError } from "../errors.js";
import { UpstreamError } from "../nodered/client.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { invoke, readTool } from "./shared.js";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_SINCE = "15m";
const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function invalidSince(raw: string): McpError {
  return new McpError("ERR_SCHEMA_VALIDATION", `Invalid since value "${raw}"`, { since: raw });
}

function parseSince(raw: string, nowMs: number): number {
  const trimmed = raw.trim();
  const relative = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(trimmed);
  if (relative) {
    const durationMs = Math.floor(Number(relative[1]) * DURATION_UNITS[relative[2]]);
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw invalidSince(raw);
    const start = nowMs - durationMs;
    if (!Number.isFinite(start) || start <= 0) throw invalidSince(raw);
    return start;
  }
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value <= 0) throw invalidSince(raw);
    return value < 1e12 ? value * 1000 : value;
  }
  if (trimmed.startsWith("-")) throw invalidSince(raw);
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) throw invalidSince(raw);
  return parsed;
}

async function readBoundedBody(response: Response, path: string): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new UpstreamError(`Loki response body exceeds ${MAX_BODY_BYTES} bytes`, {
      status: response.status,
      method: "GET",
      path,
    });
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError(`Loki response body exceeds ${MAX_BODY_BYTES} bytes`, {
        status: response.status,
        method: "GET",
        path,
      });
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function redactToken(text: string, token: string | undefined): string {
  return token ? text.replaceAll(token, "[redacted]") : text;
}

interface LogEntry {
  ns: bigint;
  timestamp: string;
  line: string;
  labels: Record<string, string>;
}

export function registerLogsTools(registrar: ToolRegistrar, _context: ServerContext): void {
  void _context;
  readTool(
    registrar,
    "get_logs",
    'Query Loki logs with a LogQL selector (app label from LOKI_APP, default "node-red"; namespace label only when LOKI_NAMESPACE is set). since accepts a duration like 5m, 1h, 1d (default 15m), an ISO-8601 timestamp, or epoch ms/seconds. Optional grep filters the fetched window of the newest limit lines (default 200, max 1000) by case-insensitive literal substring. Returns lines oldest-first.',
    {
      since: z
        .string()
        .min(1)
        .optional()
        .describe("duration like 5m, 1h, 1d, an ISO-8601 timestamp, or epoch ms/seconds; default 15m"),
      grep: z
        .string()
        .min(1)
        .optional()
        .describe(
          "case-insensitive literal substring filter applied to the fetched window of the newest limit lines (default 200)",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`max lines to fetch from Loki (1-${MAX_LIMIT}; default ${DEFAULT_LIMIT})`),
    },
    (args) =>
      invoke(async () => {
        const baseUrl = process.env.LOKI_URL?.trim();
        if (!baseUrl) throw new Error("Loki not configured: LOKI_URL is unset");
        const token = process.env.LOKI_TOKEN?.trim();
        const ns = process.env.LOKI_NAMESPACE?.trim();
        const app = process.env.LOKI_APP?.trim() || "node-red";
        const selector = ns
          ? `{namespace=${JSON.stringify(ns)}, app=${JSON.stringify(app)}}`
          : `{app=${JSON.stringify(app)}}`;

        const nowMs = Date.now();
        const startMs = parseSince(args.since ?? DEFAULT_SINCE, nowMs);
        if (startMs > nowMs) {
          throw new McpError("ERR_SCHEMA_VALIDATION", "since must not be in the future", {
            since: args.since,
          });
        }
        const endMs = nowMs;
        const limit = args.limit ?? DEFAULT_LIMIT;

        const path = "/loki/api/v1/query_range";
        const url = new URL(`${baseUrl.replace(/\/+$/, "")}${path}`);
        url.searchParams.set("query", selector);
        url.searchParams.set("start", `${startMs}000000`);
        url.searchParams.set("end", `${endMs}000000`);
        url.searchParams.set("limit", String(limit));
        url.searchParams.set("direction", "backward");

        const headers: Record<string, string> = { Accept: "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;

        const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
        const text = await readBoundedBody(response, path);
        if (!response.ok) {
          const hint =
            response.status === 401 || response.status === 403
              ? " (token rejected or missing permission)"
              : "";
          const detail = redactToken(text.trim(), token);
          const suffix = detail ? `: ${truncate(detail, 300)}` : "";
          throw new UpstreamError(`Loki request failed with status ${response.status}${hint}${suffix}`, {
            status: response.status,
            method: "GET",
            path,
          });
        }

        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          throw new UpstreamError("Loki returned malformed JSON", {
            status: response.status,
            method: "GET",
            path,
          });
        }
        const payload = body as Record<string, unknown>;
        if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
          throw new UpstreamError("Loki returned malformed JSON", {
            status: response.status,
            method: "GET",
            path,
          });
        }
        if (payload.status !== "success") {
          const error = typeof payload.error === "string" ? redactToken(payload.error, token) : "";
          throw new UpstreamError(`Loki query failed: ${truncate(error, 300)}`, {
            status: response.status,
            method: "GET",
            path,
          });
        }
        const data = payload.data as Record<string, unknown> | undefined;
        if (
          data === null ||
          typeof data !== "object" ||
          data.resultType !== "streams" ||
          !Array.isArray(data.result)
        ) {
          throw new UpstreamError("Loki response missing streams result", {
            status: response.status,
            method: "GET",
            path,
          });
        }

        const entries: LogEntry[] = [];
        for (const stream of data.result) {
          if (stream === null || typeof stream !== "object" || Array.isArray(stream)) {
            throw new UpstreamError("Loki stream entry is malformed", {
              status: response.status,
              method: "GET",
              path,
            });
          }
          const streamObj = (stream as Record<string, unknown>).stream;
          const values = (stream as Record<string, unknown>).values;
          if (
            streamObj === null ||
            typeof streamObj !== "object" ||
            Array.isArray(streamObj) ||
            !Array.isArray(values)
          ) {
            throw new UpstreamError("Loki stream entry is malformed", {
              status: response.status,
              method: "GET",
              path,
            });
          }
          const labels: Record<string, string> = {};
          for (const [key, value] of Object.entries(streamObj as Record<string, unknown>)) {
            if (typeof value !== "string") {
              throw new UpstreamError("Loki stream labels must be strings", {
                status: response.status,
                method: "GET",
                path,
              });
            }
            labels[key] = value;
          }
          for (const pair of values) {
            if (
              !Array.isArray(pair) ||
              pair.length < 2 ||
              typeof pair[0] !== "string" ||
              !/^\d+$/.test(pair[0]) ||
              typeof pair[1] !== "string"
            ) {
              throw new UpstreamError("Loki stream values are malformed", {
                status: response.status,
                method: "GET",
                path,
              });
            }
            const ns = BigInt(pair[0]);
            const date = new Date(Number(ns / 1_000_000n));
            if (Number.isNaN(date.getTime())) {
              throw new UpstreamError("Loki stream values are malformed", {
                status: response.status,
                method: "GET",
                path,
              });
            }
            entries.push({
              ns,
              timestamp: date.toISOString(),
              line: pair[1],
              labels,
            });
          }
        }

        entries.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));

        // shortcut: grep filters only the newest `limit` lines fetched from Loki, so older
        // matches in the window are not seen; upgrade to a server-side LogQL line filter or a
        // full-window scan when callers need exhaustive matching.
        const needle = args.grep?.toLowerCase();
        const filtered =
          needle !== undefined
            ? entries.filter((entry) => entry.line.toLowerCase().includes(needle))
            : entries;
        const lines = filtered.slice(0, limit).map((entry) => ({
          timestamp: entry.timestamp,
          line: entry.line,
          labels: entry.labels,
        }));

        return {
          query: selector,
          since: new Date(startMs).toISOString(),
          until: new Date(endMs).toISOString(),
          limit,
          ...(args.grep !== undefined ? { grep: args.grep } : {}),
          count: lines.length,
          lines,
        };
      }),
  );
}
