import { McpError, type ErrorCode } from "../errors.js";
import type { TokenSource } from "./login.js";
import type {
  ContextScope,
  ContextValue,
  DeploymentType,
  DiagnosticsReport,
  FlowsResponse,
  ModuleInstallResult,
  NodePatch,
  NodeRedFlow,
  NodeRedNode,
  NodeRedSettings,
  NodeSetInfo,
  PostFlowsRequest,
  PostFlowsResult,
  ProbeEventsQuery,
  ProbeEventsResponse,
  RuntimeStateResponse,
} from "./types.js";

const DEPLOYMENT_TYPES: readonly DeploymentType[] = ["nodes", "flows", "full"];

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;

export interface NodeRedClientOptions {
  baseUrl: string;
  /** Unset for a Node-RED without `adminAuth`. */
  token?: string | TokenSource;
  /** Per-request timeout in ms; defaults to DEFAULT_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Timeout for module installs (slow on network storage); defaults to DEFAULT_INSTALL_TIMEOUT_MS. */
  installTimeoutMs?: number;
}

interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  json?: boolean;
  accept?: "json" | "html";
  timeoutMs?: number;
}

export class UpstreamError extends Error {
  readonly status?: number;
  readonly method: string;
  readonly path: string;
  constructor(message: string, opts: { status?: number; method: string; path: string }) {
    super(message);
    this.name = "UpstreamError";
    this.status = opts.status;
    this.method = opts.method;
    this.path = opts.path;
  }
}

function isSetCredentialValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return true;
}

function hasEmptyCredentialValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0 || value.some(hasEmptyCredentialValue);
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return true;
    const values = Object.values(value);
    return values.length === 0 || values.some(hasEmptyCredentialValue);
  }
  return false;
}

function isEmptyCredentials(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object" || Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return true;
  const values = Object.values(value);
  return values.length === 0 || values.some(hasEmptyCredentialValue);
}

function assertNoEmptyCredentials(node: { id: string; [key: string]: unknown }): void {
  if (!Object.hasOwn(node, "credentials")) return;
  if (isEmptyCredentials(node.credentials)) {
    throw new McpError(
      "ERR_CREDENTIAL_RISK",
      `Node ${node.id} has empty or null credentials; deploying this would wipe flows_cred.json entries`,
      { nodeId: node.id },
    );
  }
}

function upstreamError(
  status: number,
  method: string,
  path: string,
  body: string,
  hasToken: boolean,
): McpError | UpstreamError {
  let detail = body.trim();
  let upstreamCode: string | undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.message === "string") detail = record.message;
      if (typeof record.code === "string") upstreamCode = record.code;
    }
  } catch {
    // Non-JSON error body: fall back to the raw text.
  }
  detail = detail.trim().slice(0, 300);

  if (status === 409 || status === 400 || status === 422) {
    const code: ErrorCode = status === 409 ? "ERR_STALE_REV" : "ERR_SCHEMA_VALIDATION";
    return new McpError(code, `Node-RED ${method} ${path} returned ${status}: ${detail}`, {
      status,
      method,
      path,
      ...(upstreamCode ? { upstreamCode } : {}),
    });
  }

  let message: string;
  if (status === 401 || status === 403) {
    message = hasToken
      ? `Node-RED ${method} ${path} returned ${status}: Node-RED rejected the sidecar's admin token (not the client tier)`
      : `Node-RED ${method} ${path} returned ${status}: this Node-RED needs a login; the operator must set NODERED_USERNAME and NODERED_PASSWORD, or NODERED_TOKEN`;
  } else if (status === 404 || status === 410) {
    message = `Node-RED ${method} ${path} returned ${status}: not found (wrong route or id)`;
  } else if (status === 408 || status === 429) {
    message = `Node-RED ${method} ${path} returned ${status}: transient error, retry shortly`;
  } else if (status >= 500) {
    message = `Node-RED upstream unavailable: ${method} ${path} returned ${status}`;
  } else {
    message = `Node-RED ${method} ${path} returned unexpected status ${status}`;
  }
  if (detail) message += `: ${detail}`;
  return new UpstreamError(message, { status, method, path });
}

function toInjectProps(payload: Record<string, unknown>): Array<{ p: string; v: unknown; vt: string }> {
  return Object.entries(payload).map(([p, value]) => {
    if (typeof value === "number") return { p, v: value, vt: "num" };
    if (typeof value === "boolean") return { p, v: value, vt: "bool" };
    if (typeof value === "string") return { p, v: value, vt: "str" };
    return { p, v: JSON.stringify(value), vt: "json" };
  });
}

export class NodeRedClient {
  readonly baseUrl: string;
  private readonly token?: string | TokenSource;
  private readonly timeoutMs: number;
  private readonly installTimeoutMs: number;

  constructor(options: NodeRedClientOptions) {
    const baseUrl = options.baseUrl.trim();
    const token = typeof options.token === "string" ? options.token.trim() || undefined : options.token;
    if (!baseUrl) throw new Error("NodeRedClient requires a non-empty baseUrl");

    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new Error("NodeRedClient timeoutMs must be a positive number");
    if (!Number.isFinite(installTimeoutMs) || installTimeoutMs <= 0)
      throw new Error("NodeRedClient installTimeoutMs must be a positive number");

    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error(`Invalid Node-RED base URL: ${baseUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Node-RED base URL must use http or https");
    }

    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.installTimeoutMs = installTimeoutMs;
  }

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    if (typeof this.token !== "object") return this.send<T>(method, path, opts, this.token);
    const token = await this.token.get();
    try {
      return await this.send<T>(method, path, opts, token);
    } catch (error) {
      // Node-RED checks the token before it acts, so a write answered with 401 is safe to repeat.
      if (!(error instanceof UpstreamError) || error.status !== 401) throw error;
      this.token.invalidate(token);
      return this.send<T>(method, path, opts, await this.token.get());
    }
  }

  private async send<T>(method: string, path: string, opts: RequestOptions, token?: string): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const headers = new Headers(opts.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    headers.set("Node-RED-API-Version", "v2");
    headers.set("Accept", opts.accept === "html" ? "text/html" : "application/json");
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(opts.body);
    }

    let response: Response;
    let text: string;
    try {
      response = await fetch(this.baseUrl + path, { method, headers, body, signal });
      text = await response.text();
    } catch (error) {
      if (signal.aborted) {
        throw new UpstreamError(`Node-RED ${method} ${path} timed out after ${timeoutMs}ms`, {
          method,
          path,
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new UpstreamError(
        `Node-RED upstream unavailable: ${method} ${path} transport failure: ${message}`,
        { method, path },
      );
    }

    if (!response.ok) {
      throw upstreamError(response.status, method, path, text, token !== undefined);
    }
    if (opts.accept === "html") {
      return text as T;
    }
    if (opts.json === false || text.trim() === "") {
      return undefined as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new McpError("ERR_SCHEMA_VALIDATION", `Node-RED ${method} ${path} returned invalid JSON`, {
        status: response.status,
        method,
        path,
      });
    }
  }

  async getFlows(): Promise<FlowsResponse> {
    const data = await this.request<Record<string, unknown>>("GET", "/flows");
    const rev = data?.rev;
    if (typeof rev !== "string" || rev.trim() === "") {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        "Node-RED GET /flows response is missing a non-empty rev; Node-RED-API-Version: v2 not honoured",
        { method: "GET", path: "/flows" },
      );
    }
    if (!Array.isArray(data.flows)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", "Node-RED GET /flows response has no flows array", {
        method: "GET",
        path: "/flows",
      });
    }
    return { rev, flows: data.flows as NodeRedNode[] };
  }

  async postFlows(input: PostFlowsRequest): Promise<PostFlowsResult> {
    if (typeof input.rev !== "string" || input.rev.trim() === "") {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        "postFlows requires the live rev; GET /flows first and rebase on 409",
        { method: "POST", path: "/flows" },
      );
    }
    if (!Array.isArray(input.flows)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", "postFlows requires a flows array", {
        method: "POST",
        path: "/flows",
      });
    }
    for (const node of input.flows) {
      assertNoEmptyCredentials(node);
    }

    const deploymentType = input.deploymentType ?? "nodes";
    if (!(DEPLOYMENT_TYPES as readonly string[]).includes(deploymentType)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `Unsupported deployment type "${String(deploymentType)}"`, {
        method: "POST",
        path: "/flows",
      });
    }
    const data = await this.request<Record<string, unknown>>("POST", "/flows", {
      body: { flows: input.flows, rev: input.rev },
      headers: { "Node-RED-Deployment-Type": deploymentType },
    });
    const rev = data?.rev;
    if (typeof rev !== "string" || rev.trim() === "") {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        "Node-RED POST /flows response is missing a non-empty rev",
        {
          method: "POST",
          path: "/flows",
        },
      );
    }
    return { rev };
  }

  async getFlow(id: string): Promise<NodeRedFlow> {
    return this.request<NodeRedFlow>("GET", `/flow/${encodeURIComponent(id)}`);
  }

  async getNode(id: string): Promise<NodeRedNode> {
    const { flows } = await this.getFlows();
    const node = flows.find((candidate) => candidate.id === id);
    if (!node) {
      throw new McpError("ERR_CONFIG_REF_MISSING", `Node ${id} not found in live flows`, { nodeId: id });
    }
    const copy: NodeRedNode = { ...node };
    delete copy.credentials;
    return copy;
  }

  async getCredentialFlags(type: string, id: string): Promise<Record<string, boolean>> {
    const path = `/credentials/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
    const data = await this.request<Record<string, unknown>>("GET", path);
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `Node-RED GET ${path} response is not an object`, {
        method: "GET",
        path,
      });
    }
    const entries = Object.entries(data).map(([key, value]): [string, boolean] => {
      // Node-RED returns password fields as `has_<key>` booleans and other fields as their value.
      if (key.startsWith("has_") && typeof value === "boolean") return [key.slice(4), value];
      return [key, isSetCredentialValue(value)];
    });
    return Object.fromEntries(entries) as Record<string, boolean>;
  }

  async patchNode(id: string, patch: NodePatch): Promise<PostFlowsResult> {
    // Admin API v2 has no node-level write endpoint, so read-modify-write by node id.
    const { flows, rev } = await this.getFlows();
    const index = flows.findIndex((node) => node.id === id);
    if (index === -1) {
      throw new McpError("ERR_CONFIG_REF_MISSING", `Node ${id} not found in live flows`, { nodeId: id });
    }
    if ("credentials" in patch) {
      assertNoEmptyCredentials({ id, credentials: patch.credentials });
    }
    const nextFlows = [...flows];
    nextFlows[index] = { ...flows[index], ...patch, id };
    return this.postFlows({ flows: nextFlows, rev, deploymentType: "nodes" });
  }

  async getNodes(): Promise<NodeSetInfo[]> {
    return this.request<NodeSetInfo[]>("GET", "/nodes");
  }

  /** Fetches the editor palette HTML (node templates, registerType scripts and help blocks). */
  async getNodesHtml(): Promise<string> {
    return this.request<string>("GET", "/nodes", { accept: "html" });
  }

  async getContext(scope: ContextScope, id?: string, key?: string): Promise<ContextValue> {
    let path: string;
    if (scope === "global") {
      path = "/context/global";
    } else {
      if (!id) {
        throw new McpError("ERR_SCHEMA_VALIDATION", `getContext for scope ${scope} requires an id`, {
          scope,
        });
      }
      path = `/context/${scope}/${encodeURIComponent(id)}`;
    }
    if (key) path += `/${encodeURIComponent(key)}`;
    return this.request<ContextValue>("GET", path);
  }

  async getSettings(): Promise<NodeRedSettings> {
    return this.request<NodeRedSettings>("GET", "/settings");
  }

  async getDiagnostics(): Promise<DiagnosticsReport> {
    return this.request<DiagnosticsReport>("GET", "/diagnostics");
  }

  async getRuntimeState(): Promise<RuntimeStateResponse> {
    return this.request<RuntimeStateResponse>("GET", "/flows/state");
  }

  async setRuntimeState(state: "start" | "stop"): Promise<RuntimeStateResponse> {
    return this.request<RuntimeStateResponse>("POST", "/flows/state", { body: { state } });
  }

  async inject(id: string, payload?: Record<string, unknown>): Promise<void> {
    // The endpoint only forwards the body into the message when __user_inject_props__ is present.
    const body = payload === undefined ? {} : { __user_inject_props__: toInjectProps(payload) };
    await this.request<void>("POST", `/inject/${encodeURIComponent(id)}`, { body, json: false });
  }

  async debugToggle(id: string, enable: boolean): Promise<void> {
    const action = enable ? "enable" : "disable";
    await this.request<void>("POST", `/debug/${encodeURIComponent(id)}/${action}`, { json: false });
  }

  async installModule(module: string, version?: string): Promise<ModuleInstallResult> {
    return this.request<ModuleInstallResult>("POST", "/nodes", {
      body: { module, ...(version ? { version } : {}) },
      timeoutMs: this.installTimeoutMs,
    });
  }

  async removeModule(module: string): Promise<void> {
    await this.request<void>("DELETE", `/nodes/${encodeURI(module)}`, { json: false });
  }

  async getProbeEvents(query: ProbeEventsQuery = {}): Promise<ProbeEventsResponse> {
    const params = new URLSearchParams();
    if (query.msg_id) params.set("msg_id", query.msg_id);
    if (query.node_id) params.set("node_id", query.node_id);
    if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0)
      params.set("limit", String(query.limit));
    const qs = params.toString();
    const path = qs ? `/mcp-probe/events?${qs}` : "/mcp-probe/events";
    const data = await this.request<ProbeEventsResponse>("GET", path);
    if (!Array.isArray(data?.events)) {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        "Node-RED GET /mcp-probe/events response has no events array",
        { method: "GET", path },
      );
    }
    return data;
  }
}
