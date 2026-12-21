import { McpError, type ErrorCode } from "../errors.js";
import type {
  ContextScope,
  ContextValue,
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
  RuntimeStateResponse,
} from "./types.js";

export interface NodeRedClientOptions {
  baseUrl: string;
  token: string;
}

interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  json?: boolean;
}

function isEmptyCredentials(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object" || Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return true;
  return Object.keys(value).length === 0;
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

function upstreamError(status: number, method: string, path: string, body: string): McpError {
  let code: ErrorCode;
  if (status === 409) code = "ERR_STALE_REV";
  else if (status === 401 || status === 403) code = "ERR_TIER_FORBIDDEN";
  else if (status === 404 || status === 410) code = "ERR_CONFIG_REF_MISSING";
  else if (status >= 400 && status < 500) code = "ERR_SCHEMA_VALIDATION";
  else code = "ERR_POST_DEPLOY_ERRORS";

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

  return new McpError(code, `Node-RED ${method} ${path} returned ${status}: ${detail}`, {
    status,
    method,
    path,
    ...(upstreamCode ? { upstreamCode } : {}),
  });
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
  private readonly token: string;

  constructor(options: NodeRedClientOptions) {
    const baseUrl = options.baseUrl.trim();
    const token = options.token.trim();
    if (!baseUrl) throw new Error("NodeRedClient requires a non-empty baseUrl");
    if (!token) throw new Error("NodeRedClient requires a non-empty token");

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
  }

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      "Node-RED-API-Version": "v2",
      Accept: "application/json",
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    Object.assign(headers, opts.headers);

    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, { method, headers, body });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new McpError(
        "ERR_POST_DEPLOY_ERRORS",
        `Node-RED admin API ${method} ${path} failed: ${message}`,
        {
          method,
          path,
        },
      );
    }

    const text = await response.text();
    if (!response.ok) {
      throw upstreamError(response.status, method, path, text);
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
    if (typeof rev !== "string" || rev.length === 0) {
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
    if (!input.rev || input.rev.trim() === "") {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        "postFlows requires the live rev; GET /flows first and rebase on 409",
        { method: "POST", path: "/flows" },
      );
    }
    for (const node of input.flows) {
      assertNoEmptyCredentials(node);
    }

    const deploymentType = input.deploymentType ?? "nodes";
    const data = await this.request<Record<string, unknown>>("POST", "/flows", {
      body: { flows: input.flows, rev: input.rev },
      headers: { "Node-RED-Deployment-Type": deploymentType },
    });
    const rev = data?.rev;
    if (typeof rev !== "string" || rev.length === 0) {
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
    });
  }

  async removeModule(module: string): Promise<void> {
    await this.request<void>("DELETE", `/nodes/${encodeURI(module)}`, { json: false });
  }
}
