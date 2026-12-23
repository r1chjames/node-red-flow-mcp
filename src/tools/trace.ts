import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { McpError, isMcpError } from "../errors.js";
import { UpstreamError } from "../nodered/client.js";
import type { ProbeEvent, ProbeEventsQuery, ProbeEventsResponse } from "../nodered/types.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { clientFromEnv } from "./inspect.js";

/** The Node-RED operations needed by the trace tool. */
export interface TraceClient {
  getProbeEvents(query?: ProbeEventsQuery): Promise<ProbeEventsResponse>;
}

export interface TraceToolsOptions {
  /** Probe client for /mcp-probe/events (tests); defaults to NODERED_URL/NODERED_TOKEN. */
  client?: TraceClient;
  /** Poll interval timer; defaults to setTimeout. Tests inject an immediate stub. */
  wait?: (ms: number) => Promise<void>;
  /** Milliseconds between probe polls; defaults to 200. */
  pollIntervalMs?: number;
}

const MAX_TRACE_SECONDS = 60;
const DEFAULT_POLL_INTERVAL_MS = 200;
const EVENT_LIMIT = 500;
const ALIAS_PATTERN = /^[0-9a-f]{12}$/;

interface Hop {
  from_node: string;
  to_node: string;
  port: number | null;
  ts: number;
  summary: string;
}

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

function eventKey(event: ProbeEvent): string {
  return [event.type, event.msgid, event.from, event.to, event.port, event.ts, event.summary].join("|");
}

function touching(event: ProbeEvent, nodeId: string): boolean {
  return event.from === nodeId || event.to === nodeId;
}

function newestEvent(events: ProbeEvent[]): ProbeEvent | undefined {
  let best: ProbeEvent | undefined;
  for (const event of events) {
    if (!best || event.ts >= best.ts) best = event;
  }
  return best;
}

function renderTable(hops: Hop[]): string {
  if (hops.length === 0) return "(no hops observed)";
  const cell = (value: unknown): string => String(value ?? "").replace(/[\t\r\n]+/g, " ");
  const lines = ["from_node\tto_node\tport\tts\tsummary"];
  for (const hop of hops) {
    lines.push(
      [cell(hop.from_node), cell(hop.to_node), cell(hop.port), cell(hop.ts), cell(hop.summary)].join("\t"),
    );
  }
  return lines.join("\n");
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]+/g, "_");
}

function renderMermaid(hops: Hop[], nodes: string[]): string {
  if (hops.length === 0) return "sequenceDiagram";
  const aliases = new Map<string, string>();
  nodes.forEach((node, index) => aliases.set(node, `n${index}`));
  const lines = ["sequenceDiagram"];
  nodes.forEach((node, index) => {
    lines.push(`participant n${index} as ${safeId(node)}`);
  });
  for (const hop of hops) {
    const from = aliases.get(hop.from_node);
    const to = aliases.get(hop.to_node);
    if (!from || !to) continue;
    lines.push(`${from}->>${to}: port ${hop.port === null ? "-" : hop.port}`);
  }
  return lines.join("\n");
}

export function registerTraceTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: TraceToolsOptions = {},
): void {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const wait =
    options.wait ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, ms);
        (handle as { unref?: () => void }).unref?.();
      }));
  const getClient = (): TraceClient => options.client ?? clientFromEnv();

  readTool(
    registrar,
    "trace_message",
    "Trace one message hop by hop through the optional read-only /mcp-probe events plugin for up to 60 seconds and return correlated hops as JSON, a table and a mermaid sequence diagram.",
    {
      msg_id: z
        .string()
        .min(1)
        .optional()
        .describe("raw _msgid or 12-hex correlated_msg_id from /mcp-probe/events"),
      node_id: z.string().min(1).optional().describe("node id where the traced message enters"),
      seconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_TRACE_SECONDS)
        .default(10)
        .describe(`trace window in seconds (1-${MAX_TRACE_SECONDS}, default 10)`),
    },
    (args) =>
      invoke(async () => {
        if (!args.msg_id && !args.node_id) {
          throw new McpError("ERR_SCHEMA_VALIDATION", "trace_message requires msg_id or node_id");
        }
        if (args.msg_id && args.node_id) {
          throw new McpError("ERR_SCHEMA_VALIDATION", "trace_message accepts msg_id or node_id, not both");
        }
        const client = getClient();
        const windowMs = args.seconds * 1000;
        const aliasMode = args.msg_id !== undefined && ALIAS_PATTERN.test(args.msg_id);
        const observed: ProbeEvent[] = [];
        const counts = new Map<string, number>();
        let baseline = new Set<string>();
        let selectedAlias: string | null = null;

        const record = (events: ProbeEvent[]): void => {
          const snapshotOrdinals = new Map<string, number>();
          for (const event of events) {
            const key = eventKey(event);
            const ordinal = snapshotOrdinals.get(key) ?? 0;
            snapshotOrdinals.set(key, ordinal + 1);
            if (ordinal < (counts.get(key) ?? 0)) continue;
            counts.set(key, ordinal + 1);
            observed.push(event);
          }
        };

        let pollIndex = 0;
        let elapsed = 0;
        for (;;) {
          const response =
            args.msg_id && !aliasMode
              ? await client.getProbeEvents({ msg_id: args.msg_id, limit: EVENT_LIMIT })
              : await client.getProbeEvents({ limit: EVENT_LIMIT });
          const snapshot = response.events;
          record(snapshot);
          if (!args.msg_id) {
            const nodeId = args.node_id ?? "";
            if (pollIndex === 0) {
              baseline = new Set(
                snapshot.filter((event) => touching(event, nodeId)).map((event) => event.msgid),
              );
            } else if (selectedAlias === null) {
              const fresh = snapshot.filter((event) => touching(event, nodeId) && !baseline.has(event.msgid));
              const best = newestEvent(fresh);
              if (best) selectedAlias = best.msgid;
            }
          }
          pollIndex += 1;
          if (elapsed >= windowMs) break;
          const delay = Math.min(pollIntervalMs, windowMs - elapsed);
          await wait(delay);
          elapsed += delay;
        }

        if (aliasMode) {
          selectedAlias = observed.some((event) => event.msgid === args.msg_id)
            ? (args.msg_id ?? null)
            : null;
        } else if (args.msg_id) {
          selectedAlias = observed[0]?.msgid ?? null;
        } else if (selectedAlias === null) {
          const nodeId = args.node_id ?? "";
          const baselineEvents = observed.filter(
            (event) => baseline.has(event.msgid) && touching(event, nodeId),
          );
          const best = newestEvent(baselineEvents);
          if (best) selectedAlias = best.msgid;
        }

        const correlated =
          selectedAlias === null ? [] : observed.filter((event) => event.msgid === selectedAlias);
        const hops: Hop[] = correlated
          .map((event, index) => ({ event, index }))
          .filter(
            ({ event }) =>
              event.type === "send" && typeof event.from === "string" && typeof event.to === "string",
          )
          .sort((a, b) => a.event.ts - b.event.ts || a.index - b.index)
          .map(({ event }) => ({
            from_node: event.from as string,
            to_node: event.to as string,
            port: event.port,
            ts: event.ts,
            summary: event.summary,
          }));

        const nodes: string[] = [];
        const nodeSeen = new Set<string>();
        for (const hop of hops) {
          for (const node of [hop.from_node, hop.to_node]) {
            if (nodeSeen.has(node)) continue;
            nodeSeen.add(node);
            nodes.push(node);
          }
        }

        return {
          query: {
            ...(args.msg_id ? { msg_id: args.msg_id } : {}),
            ...(args.node_id ? { node_id: args.node_id } : {}),
            seconds: args.seconds,
          },
          correlated_msg_id: selectedAlias ?? null,
          hops,
          nodes,
          table: renderTable(hops),
          mermaid: renderMermaid(hops, nodes),
        };
      }),
  );
}
