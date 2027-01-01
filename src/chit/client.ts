import { createHash } from "node:crypto";

/** Chit gateway client for the async deploy-approval contract (chit#70). */

export type ChitRequestStatus = "pending" | "approved" | "denied" | "expired";

export interface ChitApprovalRequest {
  deploy_id: string;
  binding_hash: string;
  base_rev: string;
  deployment_type: string;
  note?: string;
  /** Who or what is asking, shown to the approver. */
  caller?: string;
  /** Credential-free description of the change, shown to the approver. */
  diff_summary?: string;
  /** Tabs/flow labels the change touches. */
  affected_tabs?: string[];
  /** True when the change touches a protected flow (invariant 8). */
  protected?: boolean;
}

export interface ChitRequestCreated {
  request_id: string;
  status: ChitRequestStatus;
  /** Echoed by the gateway when it binds the request; checked against the request hash. */
  binding_hash?: string;
}

export interface ChitRequestStatusResult {
  request_id: string;
  status: ChitRequestStatus;
  reason?: string;
  /** The hash the gateway says it is approving; checked against the requested hash. */
  binding_hash?: string;
}

export interface ChitGatewayClientOptions {
  baseUrl: string;
  token: string;
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetch?: FetchLike;
  /** Per-request timeout in ms; defaults to DEFAULT_CHIT_TIMEOUT_MS. */
  timeoutMs?: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_ACTIONS_PATH = "/actions";

export const DEFAULT_CHIT_TIMEOUT_MS = 10_000;

/** Canonical JSON: object keys sorted recursively, undefined object entries omitted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** Binds an approval request to the exact diff, base rev, deploy type and credential digest. */
export function approvalBindingHash(binding: {
  diff: unknown;
  base_rev: string;
  deployment_type: string;
  /** Keyed digest of credential differences; absent for admin actions that carry no flows. */
  credential_digest?: string;
}): string {
  return createHash("sha256").update(canonicalJson(binding), "utf8").digest("hex");
}

function normalizeStatus(raw: unknown): ChitRequestStatus {
  if (typeof raw !== "string") {
    throw new Error("node-red-flow-mcp: chit gateway returned a non-string status");
  }
  switch (raw.toLowerCase()) {
    case "pending":
      return "pending";
    case "approved":
    case "executed":
      return "approved";
    case "denied":
    case "rejected":
      return "denied";
    case "expired":
      return "expired";
    default:
      throw new Error(`node-red-flow-mcp: chit gateway returned unknown status "${raw}"`);
  }
}

function parseJsonObject(text: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`node-red-flow-mcp: chit gateway ${what} response was not JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`node-red-flow-mcp: chit gateway ${what} response was not an object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Env configuration: CHIT_URL (gateway base URL), CHIT_TOKEN (bearer token).
 * Endpoints: POST {CHIT_URL}/actions (request_action), GET {CHIT_URL}/actions/{id} (status).
 */
export class ChitGatewayClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: ChitGatewayClientOptions) {
    if (typeof options.baseUrl !== "string" || options.baseUrl.trim() === "") {
      throw new Error("node-red-flow-mcp: CHIT_URL is required");
    }
    if (typeof options.token !== "string" || options.token.trim() === "") {
      throw new Error("node-red-flow-mcp: CHIT_TOKEN is required");
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_CHIT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new Error("node-red-flow-mcp: chit client timeoutMs must be a positive number");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = timeoutMs;
  }

  private async call(what: string, path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          ...(init.headers ?? {}),
        },
      });
      text = await response.text();
    } catch (error) {
      if (signal.aborted) {
        throw new Error(`node-red-flow-mcp: chit gateway ${what} timed out after ${this.timeoutMs}ms`, {
          cause: error,
        });
      }
      throw new Error(
        `node-red-flow-mcp: chit gateway ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!response.ok) {
      throw new Error(`node-red-flow-mcp: chit gateway ${what} returned HTTP ${response.status}`);
    }
    return parseJsonObject(text, what);
  }

  async requestAction(request: ChitApprovalRequest): Promise<ChitRequestCreated> {
    const body: Record<string, unknown> = {
      action: "deploy_approval",
      deploy_id: request.deploy_id,
      binding_hash: request.binding_hash,
      base_rev: request.base_rev,
      deployment_type: request.deployment_type,
    };
    if (request.note !== undefined) body.note = request.note;
    if (request.caller !== undefined) body.caller = request.caller;
    if (request.diff_summary !== undefined) body.diff_summary = request.diff_summary;
    if (request.affected_tabs !== undefined) body.affected_tabs = request.affected_tabs;
    if (request.protected !== undefined) body.protected = request.protected;
    const payload = await this.call("request_action", DEFAULT_ACTIONS_PATH, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (typeof payload.request_id !== "string" || payload.request_id === "") {
      throw new Error("node-red-flow-mcp: chit gateway request_action response missing request_id");
    }
    const status = normalizeStatus(payload.status ?? "pending");
    const created: ChitRequestCreated = { request_id: payload.request_id, status };
    if (typeof payload.binding_hash === "string" && payload.binding_hash !== "") {
      created.binding_hash = payload.binding_hash;
    }
    return created;
  }

  async pollStatus(requestId: string): Promise<ChitRequestStatusResult> {
    const payload = await this.call(
      "poll status",
      `${DEFAULT_ACTIONS_PATH}/${encodeURIComponent(requestId)}`,
      { method: "GET" },
    );
    const status = normalizeStatus(payload.status);
    const result: ChitRequestStatusResult = {
      request_id: typeof payload.request_id === "string" ? payload.request_id : requestId,
      status,
    };
    if (typeof payload.reason === "string" && payload.reason !== "") result.reason = payload.reason;
    if (typeof payload.binding_hash === "string" && payload.binding_hash !== "") {
      result.binding_hash = payload.binding_hash;
    }
    return result;
  }
}

export function chitClientFromEnv(env: NodeJS.ProcessEnv = process.env): ChitGatewayClient {
  const baseUrl = env.CHIT_URL?.trim();
  const token = env.CHIT_TOKEN?.trim();
  if (!baseUrl || !token) {
    throw new Error("node-red-flow-mcp: CHIT_URL and CHIT_TOKEN are required for the chit approval backend");
  }
  return new ChitGatewayClient({ baseUrl, token });
}
