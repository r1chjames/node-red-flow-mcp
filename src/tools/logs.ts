import { z } from "zod";
import { McpError } from "../errors.js";
import { UpstreamError } from "../nodered/client.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { invoke, readTool } from "./inspect.js";

const LIMIT = 200;
const DEFAULT_SINCE = "15m";
const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseSince(raw: string, nowMs: number): number {
  const trimmed = raw.trim();
  const relative = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(trimmed);
  if (relative) return nowMs - Number(relative[1]) * DURATION_UNITS[relative[2]];
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `Invalid since value "${raw}"`, { since: raw });
  }
  return parsed;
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
    'Query Loki logs with a LogQL selector (defaults {namespace="smart-home", app="node-red"}). since accepts a duration like 5m, 1h, 1d (default 15m), an ISO-8601 timestamp, or epoch ms/seconds. Optional grep filters log lines by case-insensitive literal substring. Returns up to 200 lines oldest-first.',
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
        .describe("case-insensitive literal substring filter applied to log lines"),
    },
    (args) =>
      invoke(async () => {
        const baseUrl = process.env.LOKI_URL?.trim();
        if (!baseUrl) throw new Error("Loki not configured: LOKI_URL is unset");
        const token = process.env.LOKI_TOKEN?.trim();
        const ns = process.env.LOKI_NAMESPACE?.trim() || "smart-home";
        const app = process.env.LOKI_APP?.trim() || "node-red";
        const selector = `{namespace=${JSON.stringify(ns)}, app=${JSON.stringify(app)}}`;

        const nowMs = Date.now();
        const startMs = parseSince(args.since ?? DEFAULT_SINCE, nowMs);
        if (startMs > nowMs) {
          throw new McpError("ERR_SCHEMA_VALIDATION", "since must not be in the future", {
            since: args.since,
          });
        }
        const endMs = nowMs;

        const path = "/loki/api/v1/query_range";
        const url = new URL(`${baseUrl.replace(/\/+$/, "")}${path}`);
        url.searchParams.set("query", selector);
        url.searchParams.set("start", `${startMs}000000`);
        url.searchParams.set("end", `${endMs}000000`);
        url.searchParams.set("limit", String(LIMIT));
        url.searchParams.set("direction", "backward");

        const headers: Record<string, string> = { Accept: "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;

        const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
        const text = await response.text();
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
            entries.push({
              ns,
              timestamp: new Date(Number(ns / 1_000_000n)).toISOString(),
              line: pair[1],
              labels,
            });
          }
        }

        entries.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));

        const needle = args.grep?.toLowerCase();
        const filtered =
          needle !== undefined
            ? entries.filter((entry) => entry.line.toLowerCase().includes(needle))
            : entries;
        const lines = filtered.slice(0, LIMIT).map((entry) => ({
          timestamp: entry.timestamp,
          line: entry.line,
          labels: entry.labels,
        }));

        return {
          query: selector,
          since: new Date(startMs).toISOString(),
          until: new Date(endMs).toISOString(),
          limit: LIMIT,
          ...(args.grep !== undefined ? { grep: args.grep } : {}),
          count: lines.length,
          lines,
        };
      }),
  );
}
