import { Worker } from "node:worker_threads";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isProtectedFlowNode, protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import { McpError, isMcpError } from "../errors.js";
import { NodeRedClient, UpstreamError } from "../nodered/client.js";
import type { NodeRedNode } from "../nodered/types.js";
import { SENSITIVE_KEY } from "../sensitive.js";
import type { ServerContext, ToolRegistrar } from "../server.js";

export interface InspectToolsOptions {
  /** Override the Admin API client (tests); defaults to NODERED_URL / NODERED_TOKEN. */
  client?: NodeRedClient;
  /** Protected tab ids; defaults to the #31 env/file allowlist. */
  protectedTabs?: () => Set<string>;
}
const DEFAULT_NODERED_URL = "http://127.0.0.1:1880";

export function clientFromEnv(): NodeRedClient {
  const baseUrl = process.env.NODERED_URL?.trim() || DEFAULT_NODERED_URL;
  const token = process.env.NODERED_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "node-red-flow-mcp: NODERED_TOKEN is not configured; cannot reach the Node-RED Admin API",
    );
  }
  return new NodeRedClient({ baseUrl, token });
}

function ok(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export async function invoke(action: () => Promise<unknown>): Promise<CallToolResult> {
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

export function readTool<S extends z.ZodRawShape>(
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

function isTab(node: NodeRedNode): boolean {
  return node.type === "tab";
}

function isSubflowDefinition(node: NodeRedNode): boolean {
  return node.type === "subflow";
}

function isDisabled(node: NodeRedNode): boolean {
  return node.disabled === true || node.d === true;
}

function flowOf(node: NodeRedNode): string | undefined {
  return typeof node.z === "string" && node.z !== "" ? node.z : undefined;
}

function isConfigNode(node: NodeRedNode): boolean {
  if (flowOf(node) !== undefined) return false;
  return !["tab", "subflow", "group", "comment"].includes(node.type) && !node.type.startsWith("subflow:");
}

function isUnsetCredential(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

/** Reports which credential keys are present, never their values. */
function credentialFlags(node: NodeRedNode): Record<string, boolean> {
  const credentials = node.credentials;
  if (credentials === null || typeof credentials !== "object" || Array.isArray(credentials)) {
    return {};
  }
  const flags: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(credentials as Record<string, unknown>)) {
    flags[key] = !isUnsetCredential(value);
  }
  return flags;
}

function stripCredentials(node: NodeRedNode): Record<string, unknown> {
  const copy: Record<string, unknown> = deepStripCredentials(node) as Record<string, unknown>;
  return copy;
}

/** Deep-removes every `credentials` property, wherever it sits in the payload. */
function deepStripCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => deepStripCredentials(item));
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "credentials") continue;
      copy[key] = deepStripCredentials(entry);
    }
    return copy;
  }
  return value;
}

/** Output port targets, with link-out `links` surfaced as an adjacency port. */
function portTargets(node: NodeRedNode): string[][] {
  const ports = Array.isArray(node.wires)
    ? node.wires.map((port) =>
        Array.isArray(port) ? port.filter((target): target is string => typeof target === "string") : [],
      )
    : [];
  const links = Array.isArray(node.links)
    ? node.links.filter((target): target is string => typeof target === "string")
    : [];
  if (links.length === 0) return ports;
  if (ports.every((targets) => targets.length === 0)) return [links];
  return [...ports, links];
}

interface WireEdge {
  from: string;
  port: number;
  to: string;
}

function collectEdges(nodes: NodeRedNode[]): WireEdge[] {
  const edges: WireEdge[] = [];
  for (const node of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    portTargets(node).forEach((targets, port) => {
      for (const to of targets) edges.push({ from: node.id, port, to });
    });
  }
  return edges;
}

/** Deterministic wire-order traversal: BFS from source nodes sorted by id, leftovers sorted by id. */
function orderByWire(nodes: NodeRedNode[], edges: WireEdge[]): NodeRedNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const incomingCount = new Map<string, number>();
  for (const edge of edges) incomingCount.set(edge.to, (incomingCount.get(edge.to) ?? 0) + 1);

  const queue = nodes
    .filter((node) => (incomingCount.get(node.id) ?? 0) === 0)
    .map((node) => node.id)
    .sort((a, b) => a.localeCompare(b));
  const seen = new Set<string>();
  const ordered: NodeRedNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined || seen.has(id)) continue;
    const node = byId.get(id);
    if (!node) continue;
    seen.add(id);
    ordered.push(node);
    for (const edge of edges) {
      if (edge.from === id && !seen.has(edge.to)) queue.push(edge.to);
    }
  }
  for (const node of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!seen.has(node.id)) ordered.push(node);
  }
  return ordered;
}

function flowHeader(flow: NodeRedNode, protectedIds: Set<string>): Record<string, unknown> {
  const label =
    typeof flow.label === "string"
      ? flow.label
      : typeof flow.name === "string"
        ? flow.name
        : typeof flow.id === "string"
          ? flow.id
          : "";
  return {
    id: flow.id,
    label,
    disabled: isDisabled(flow),
    protected: isProtectedFlowNode(flow, protectedIds),
  };
}

const KEY_CONFIG_FIELDS = ["topic", "property", "payloadType", "url", "entity_id", "broker", "command"];

function keyConfig(node: NodeRedNode): Record<string, unknown> {
  const key: Record<string, unknown> = {};
  for (const field of KEY_CONFIG_FIELDS) {
    const value = node[field];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      key[field] = value;
    }
  }
  if (typeof node.func === "string") {
    key.func_lines = node.func.split(/\r?\n/).length;
  }
  return key;
}

function referencedConfigIds(node: NodeRedNode, configIds: Set<string>): Array<Record<string, unknown>> {
  const refs: Array<Record<string, unknown>> = [];
  for (const [field, value] of Object.entries(node)) {
    if (["id", "z", "type", "name", "credentials", "wires", "links"].includes(field)) continue;
    if (typeof value === "string" && configIds.has(value)) refs.push({ field, id: value });
  }
  return refs;
}

const SEARCH_FIELDS = ["name", "func", "initialize", "finalize", "topic", "property"] as const;

const REGEX_FIELD_LIMIT = 20_000;
// syntactic ReDoS guard: fast rejection of common catastrophic patterns, backed by a
// worker timeout below for anything it misses.
function isComplexPattern(source: string): boolean {
  if (/\\[1-9]/.test(source)) return true;
  const QUANTIFIER = /[+*{?]/;
  const stack: boolean[] = [];
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      stack.push(false);
      if (source[i + 1] === "?") {
        // Skip group header modifiers: (?:, (?=, (?!, (?<=, (?<!, (?<name>.
        i += 2;
        if (source[i] === "<" && source[i + 1] !== "=" && source[i + 1] !== "!") {
          const close = source.indexOf(">", i);
          if (close !== -1) i = close;
        }
      }
      continue;
    }
    if (char === ")") {
      const bodyHasQuantifierOrAlternation = stack.pop() ?? false;
      const quantified = source[i + 1] !== undefined && QUANTIFIER.test(source[i + 1]);
      if (bodyHasQuantifierOrAlternation && quantified) return true;
      if (stack.length > 0 && (bodyHasQuantifierOrAlternation || quantified)) {
        stack[stack.length - 1] = true;
      }
      continue;
    }
    if (char === "|") {
      if (stack.length > 0) stack[stack.length - 1] = true;
      continue;
    }
    if (QUANTIFIER.test(char) && stack.length > 0) {
      stack[stack.length - 1] = true;
    }
  }
  return false;
}

interface Matcher {
  test(text: string): boolean;
  matchingLine(text: string): string | undefined;
}

interface RegexQuery {
  source: string;
  flags: string;
}

function parseRegexQuery(query: string): RegexQuery | undefined {
  const regexLiteral = /^\/(.+)\/([dgimsuy]*)$/.exec(query);
  if (!regexLiteral) return undefined;
  const source = regexLiteral[1];
  if (isComplexPattern(source)) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      "search regex too complex: nested quantifiers, ambiguous alternation and backreferences are rejected",
      { query },
    );
  }
  // Drop g and y so matching is stateless and never order-dependent.
  const flags = regexLiteral[2].replace(/[gy]/g, "");
  try {
    new RegExp(source, flags);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new McpError("ERR_SCHEMA_VALIDATION", `Invalid regex in search query: ${detail}`, {
      query,
    });
  }
  return { source, flags };
}

function buildSubstringMatcher(query: string): Matcher {
  const needle = query.toLowerCase();
  return {
    test: (text) => text.toLowerCase().includes(needle),
    matchingLine: (text) => text.split(/\r?\n/).find((candidate) => candidate.toLowerCase().includes(needle)),
  };
}

function snippetFor(text: string, matcher: Matcher): string {
  const line = matcher.matchingLine(text) ?? text.split(/\r?\n/)[0] ?? "";
  return line.trim().slice(0, 120);
}

// Regex matching runs in a worker so a pathological pattern cannot block the event loop
// (and /healthz) and is terminated after SEARCH_TIMEOUT_MS.
const SEARCH_TIMEOUT_MS = 1_000;

const SEARCH_WORKER_SOURCE = `
import { parentPort, workerData } from "node:worker_threads";
const { source, flags, flows, type, flow, fields, fieldLimit } = workerData;
const pattern = new RegExp(source, flags);
const test = (text) => pattern.test(text.slice(0, fieldLimit));
const matchingLine = (text) => {
  const lines = text.split(/\\r?\\n/);
  const single = lines.find((candidate) => test(candidate));
  if (single !== undefined) return single;
  const match = pattern.exec(text.slice(0, fieldLimit));
  if (!match) return undefined;
  const lineIndex = text.slice(0, match.index).split(/\\r?\\n/).length - 1;
  return lines[lineIndex];
};
const snippetFor = (text) => {
  const line = matchingLine(text) ?? text.split(/\\r?\\n/)[0] ?? "";
  return line.trim().slice(0, 120);
};
const flowOf = (node) => (typeof node.z === "string" && node.z !== "" ? node.z : undefined);
const matches = [];
for (const node of [...flows].sort((a, b) => a.id.localeCompare(b.id))) {
  if (type !== null && node.type !== type) continue;
  if (flow !== null && flowOf(node) !== flow) continue;
  const matchedFields = [];
  const snippets = {};
  for (const field of fields) {
    const value = node[field];
    if (typeof value !== "string" || value === "") continue;
    if (!test(value)) continue;
    matchedFields.push(field);
    if (snippets[field] === undefined) snippets[field] = snippetFor(value);
  }
  if (matchedFields.length === 0) continue;
  const entry = { id: node.id, type: node.type };
  if (typeof node.name === "string" && node.name !== "") entry.name = node.name;
  const nodeFlow = flowOf(node);
  if (nodeFlow) entry.flow = nodeFlow;
  entry.matched_fields = matchedFields;
  entry.snippets = snippets;
  matches.push(entry);
}
parentPort.postMessage({ matches });
`;

interface RegexSearchRequest {
  query: string;
  source: string;
  flags: string;
  flows: NodeRedNode[];
  type: string | null;
  flow: string | null;
}

function searchRegexInWorker(
  request: RegexSearchRequest,
): Promise<{ matches: Array<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SEARCH_WORKER_SOURCE, {
      eval: true,
      workerData: { ...request, fields: SEARCH_FIELDS, fieldLimit: REGEX_FIELD_LIMIT },
    });
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      settle();
    };
    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new McpError("ERR_SCHEMA_VALIDATION", `search regex timed out after ${SEARCH_TIMEOUT_MS}ms`, {
            query: request.query,
          }),
        ),
      );
    }, SEARCH_TIMEOUT_MS);
    worker.once("message", (message: { matches: Array<Record<string, unknown>> }) => {
      finish(() => resolve(message));
    });
    worker.once("error", (error) => finish(() => reject(error)));
    worker.once("exit", (code) => {
      finish(() => reject(new Error(`search worker exited without a result (code ${code})`)));
    });
  });
}

const CREDENTIAL_URL = /([a-z][a-z0-9+.-]*:\/\/)([^/\s]*@)/gi;

function redactSecrets(value: unknown, key?: string): unknown {
  if (key !== undefined && SENSITIVE_KEY.test(key)) return "[redacted]";
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (typeof value === "string") {
    return value.replace(CREDENTIAL_URL, "$1[redacted]@");
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value)) {
      copy[entryKey] = redactSecrets(entryValue, entryKey);
    }
    return copy;
  }
  return value;
}

export function registerInspectTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: InspectToolsOptions = {},
): void {
  let client: NodeRedClient | undefined = options.client;
  const getClient = (): NodeRedClient => {
    client ??= clientFromEnv();
    return client;
  };
  const protectedTabs = options.protectedTabs ?? (() => protectedFlowsFromEnv());

  readTool(
    registrar,
    "list_flows",
    "List tabs and subflows with id, label, disabled and protected flags, node count and a one-line summary.",
    { include_disabled: z.boolean().optional() },
    (args) =>
      invoke(async () => {
        const { flows } = await getClient().getFlows();
        const protectedIds = protectedTabs();
        const entries = flows
          .filter((node) => isTab(node) || isSubflowDefinition(node))
          .map((node) => {
            const id = node.id;
            const label =
              typeof node.label === "string" ? node.label : typeof node.name === "string" ? node.name : id;
            const nodeCount = flows.filter((candidate) => flowOf(candidate) === id).length;
            const disabled = isDisabled(node);
            const isProtected = isProtectedFlowNode(node, protectedIds);
            return {
              id,
              label,
              type: node.type,
              disabled,
              protected: isProtected,
              nodeCount,
              summary: `${label} — ${nodeCount} nodes${disabled ? ", disabled" : ""}${isProtected ? ", protected" : ""}`,
            };
          })
          .filter((entry) => (args.include_disabled ?? false) || !entry.disabled)
          .sort((a, b) => a.id.localeCompare(b.id));
        return { count: entries.length, flows: entries };
      }),
  );

  readTool(
    registrar,
    "get_flow",
    "Inspect one tab or subflow: outline (deterministic wire order), graph (A --> B adjacency incl. ports) or raw json.",
    {
      id: z.string().min(1),
      format: z.enum(["outline", "graph", "json"]).optional(),
    },
    (args) =>
      invoke(async () => {
        const { flows } = await getClient().getFlows();
        const protectedIds = protectedTabs();
        const flow = flows.find((node) => node.id === args.id && (isTab(node) || isSubflowDefinition(node)));
        if (!flow) {
          throw new McpError("ERR_CONFIG_REF_MISSING", `Flow ${args.id} not found in live flows`, {
            flowId: args.id,
          });
        }
        const members = flows.filter((node) => flowOf(node) === args.id);
        const format = args.format ?? "outline";
        const header = flowHeader(flow, protectedIds);

        if (format === "json") {
          return {
            flow: deepStripCredentials(flow),
            format,
            nodes: [...members]
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((node) => deepStripCredentials(node)),
          };
        }
        const edges = collectEdges(members);
        if (format === "graph") {
          const orderedEdges = orderByWire(members, edges).flatMap((node) =>
            edges.filter((edge) => edge.from === node.id),
          );
          const lines = orderedEdges.map((edge) =>
            edge.port === 0 ? `${edge.from} --> ${edge.to}` : `${edge.from}(${edge.port}) --> ${edge.to}`,
          );
          return { flow: header, format, lines, edges: orderedEdges };
        }
        const incoming = new Map<string, Array<{ from: string; port: number }>>();
        for (const edge of edges) {
          const list = incoming.get(edge.to) ?? [];
          list.push({ from: edge.from, port: edge.port });
          incoming.set(edge.to, list);
        }
        const nodes = orderByWire(members, edges).map((node) => ({
          id: node.id,
          type: node.type,
          ...(typeof node.name === "string" && node.name !== "" ? { name: node.name } : {}),
          key: keyConfig(node),
          in: incoming.get(node.id) ?? [],
          out: portTargets(node).map((targets, port) => ({ port, to: targets })),
        }));
        return { flow: header, format, nodes };
      }),
  );

  readTool(
    registrar,
    "get_node",
    "Get one node's full config, credential keys set/not-set (never values), wires and referenced config nodes.",
    { id: z.string().min(1) },
    (args) =>
      invoke(async () => {
        const { flows } = await getClient().getFlows();
        const node = flows.find((candidate) => candidate.id === args.id);
        if (!node) {
          throw new McpError("ERR_CONFIG_REF_MISSING", `Node ${args.id} not found in live flows`, {
            nodeId: args.id,
          });
        }
        const configNodes = new Map(flows.filter(isConfigNode).map((candidate) => [candidate.id, candidate]));
        const edges = collectEdges(flows);
        const incoming = edges
          .filter((edge) => edge.to === node.id)
          .map((edge) => ({ from: edge.from, port: edge.port }));
        const flowId = flowOf(node);
        const flow = flowId ? flows.find((candidate) => candidate.id === flowId) : undefined;
        const referenced = referencedConfigIds(node, new Set(configNodes.keys())).map((ref) => {
          const target = configNodes.get(String(ref.id));
          return {
            field: ref.field,
            id: ref.id,
            type: target?.type,
            ...(typeof target?.name === "string" ? { name: target.name } : {}),
          };
        });
        return {
          id: node.id,
          type: node.type,
          ...(flowId ? { flow: { id: flowId, label: flow?.label ?? flow?.name ?? flowId } } : {}),
          ...(isDisabled(node) ? { disabled: true } : {}),
          credentials_set: credentialFlags(node),
          config: stripCredentials(node),
          in_wires: incoming,
          out_wires: portTargets(node).map((targets, port) => ({ port, to: targets })),
          referenced_configs: referenced,
        };
      }),
  );

  readTool(
    registrar,
    "search",
    "Search node names, function bodies and topics. Plain text is a case-insensitive substring; /pattern/flags is a regex.",
    {
      query: z.string().min(1),
      type: z.string().optional(),
      flow: z.string().optional(),
    },
    (args) =>
      invoke(async () => {
        const regex = parseRegexQuery(args.query);
        const { flows } = await getClient().getFlows();
        if (regex) {
          const { matches } = await searchRegexInWorker({
            query: args.query,
            ...regex,
            flows,
            type: args.type ?? null,
            flow: args.flow ?? null,
          });
          return { query: args.query, count: matches.length, matches };
        }
        const matcher = buildSubstringMatcher(args.query);
        const matches: Array<Record<string, unknown>> = [];
        for (const node of [...flows].sort((a, b) => a.id.localeCompare(b.id))) {
          if (args.type !== undefined && node.type !== args.type) continue;
          if (args.flow !== undefined && flowOf(node) !== args.flow) continue;
          const matchedFields: string[] = [];
          const snippets: Record<string, string> = {};
          for (const field of SEARCH_FIELDS) {
            const value = node[field];
            if (typeof value !== "string" || value === "") continue;
            if (!matcher.test(value)) continue;
            matchedFields.push(field);
            if (snippets[field] === undefined) snippets[field] = snippetFor(value, matcher);
          }
          if (matchedFields.length === 0) continue;
          matches.push({
            id: node.id,
            type: node.type,
            ...(typeof node.name === "string" && node.name !== "" ? { name: node.name } : {}),
            ...(flowOf(node) ? { flow: flowOf(node) } : {}),
            matched_fields: matchedFields,
            snippets,
          });
        }
        return { query: args.query, count: matches.length, matches };
      }),
  );

  readTool(
    registrar,
    "list_config_nodes",
    "List reusable config nodes (mqtt-broker, server, tls-config, …) with ref_count and credential-set flags.",
    { type: z.string().optional() },
    (args) =>
      invoke(async () => {
        const { flows } = await getClient().getFlows();
        const configs = flows.filter(isConfigNode);
        const configIds = new Set(configs.map((node) => node.id));
        const entries = configs
          .filter((node) => args.type === undefined || node.type === args.type)
          .map((node) => {
            const refCount = flows.filter(
              (candidate) =>
                candidate.id !== node.id &&
                !isTab(candidate) &&
                !isSubflowDefinition(candidate) &&
                referencedConfigIds(candidate, configIds).some((ref) => ref.id === node.id),
            ).length;
            return {
              id: node.id,
              type: node.type,
              ...(typeof node.name === "string" ? { name: node.name } : {}),
              ref_count: refCount,
              credentials_set: credentialFlags(node),
            };
          })
          .sort((a, b) => a.id.localeCompare(b.id));
        return { count: entries.length, config_nodes: entries };
      }),
  );

  readTool(
    registrar,
    "get_context",
    "Read global, flow or node context values (optionally a single key).",
    {
      scope: z.enum(["global", "flow", "node"]),
      id: z.string().optional(),
      key: z.string().optional(),
    },
    (args) =>
      invoke(async () => {
        const value = await getClient().getContext(args.scope, args.id, args.key);
        return {
          scope: args.scope,
          ...(args.id ? { id: args.id } : {}),
          ...(args.key ? { key: args.key } : {}),
          value,
        };
      }),
  );

  readTool(
    registrar,
    "get_settings",
    "Get runtime settings with secrets (passwords, tokens, auth, credentials) redacted.",
    {},
    () =>
      invoke(async () => {
        const settings = await getClient().getSettings();
        return { settings: redactSecrets(settings) };
      }),
  );

  readTool(
    registrar,
    "get_diagnostics",
    "Get Node-RED /diagnostics payload (versions, memory, OS, runtime info).",
    {},
    () => invoke(async () => getClient().getDiagnostics()),
  );

  readTool(
    registrar,
    "get_runtime_state",
    "Get the flow runtime state (start/stop/safe) plus the live rev.",
    {},
    () =>
      invoke(async () => {
        const state = await getClient().getRuntimeState();
        const { rev } = await getClient().getFlows();
        return { state: state.state, rev };
      }),
  );
}
