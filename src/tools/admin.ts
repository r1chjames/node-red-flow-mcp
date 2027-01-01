import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { approvalBindingHash } from "../chit/client.js";
import {
  approvalBackendFromEnv,
  DEFAULT_POLL_INTERVAL_MS,
  type ApprovalBackend,
  type ApprovalRequest,
  type ApprovalTicket,
} from "../deploy/state.js";
import { McpError } from "../errors.js";
import type { NodeRedClient } from "../nodered/client.js";
import type { PaletteCache } from "../palette/cache.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { clientFromEnv, invoke } from "./inspect.js";
import { createPaletteCache } from "./palette.js";

export interface AdminToolsOptions {
  /** Override the Admin API client (tests); defaults to NODERED_URL / NODERED_TOKEN. */
  client?: NodeRedClient;
  /** Shared palette cache to invalidate after install/remove; defaults to one tied to `client`. */
  cache?: PaletteCache;
  /** Approval backend; defaults to approvalBackendFromEnv() (DEPLOY_APPROVAL none|chit). */
  backend?: ApprovalBackend;
  approvalTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 25_000;

// npm package name: unscoped `name` or scoped `@scope/name`, characters [A-Za-z0-9._-].
const MODULE_NAME_PATTERN = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

const moduleNameSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      MODULE_NAME_PATTERN.test(value) &&
      !value.split("/").some((segment) => segment === "." || segment === ".."),
    { message: "must be an npm package name: name or @scope/name with letters, digits, . _ -" },
  );

// npm version or range: numeric parts with optional x/X/*, prerelease/build tags. No URLs, paths or dist-tags.
const VERSION_CORE =
  /^v?\d+(?:\.(?:\d+|[xX*]))?(?:\.(?:\d+|[xX*]))?(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const WILDCARD_VERSION = /^(?:\*|[xX](?:\.[xX])*)$/;
const VERSION_COMPARATOR = /^(?:[\^~]|[<>]=?|=)/;
const isVersionToken = (token: string): boolean => {
  const stripped = token.replace(VERSION_COMPARATOR, "");
  return stripped === token
    ? VERSION_CORE.test(token) || WILDCARD_VERSION.test(token)
    : VERSION_CORE.test(stripped);
};
const versionSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.split("||").every((part) => {
        const clause = part.trim();
        if (clause === "") return false;
        const hyphen = clause.split(/\s+-\s+/);
        if (hyphen.length > 2) return false;
        if (hyphen.length === 2) return hyphen.every((endpoint) => VERSION_CORE.test(endpoint.trim()));
        return clause.split(/\s+/).every(isVersionToken);
      }),
    { message: "must be an npm version or range, e.g. 1.2.3, ^1.2.0 or >=1.0.0 <2.0.0" },
  );

const RUNTIME_STATE_WARNING =
  "set_runtime_state stops or starts the entire Node-RED flow runtime (all flows, not just one tab). On Longhorn-backed /data, cold-starting a stopped Node-RED pod can take up to 600s.";

function blockingNodeIds(nodes: Array<{ id: string; type: string }>, types: Set<string>): string[] {
  return nodes
    .filter((node) => types.has(node.type))
    .map((node) => node.id)
    .sort();
}

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function adminTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, context: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape).strict();
  registrar.registerTool({
    name,
    description,
    tier: "admin",
    inputSchema: shape,
    handler: (rawArgs: Record<string, unknown>, context: ServerContext) => {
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
      return handler(parsed.data, context);
    },
  });
}

function approvalBinding(tool: string, args: Record<string, unknown>, baseRev: string): string {
  return approvalBindingHash({ diff: { tool, args }, base_rev: baseRev, deployment_type: "admin" });
}

function adminRequest(
  tool: string,
  args: Record<string, unknown>,
  baseRev: string,
  note: string,
): ApprovalRequest {
  return {
    deploy_id: `admin-${tool}-${randomUUID()}`,
    binding_hash: approvalBinding(tool, args, baseRev),
    base_rev: baseRev,
    deployment_type: "admin",
    note,
  };
}

function approvalDenied(
  tool: string,
  backend: ApprovalBackend,
  ticket: ApprovalTicket,
  detail?: string,
): McpError {
  const message = detail ?? `${tool} approval ${ticket.status}${ticket.reason ? `: ${ticket.reason}` : ""}`;
  return new McpError("ERR_APPROVAL_DENIED", message, {
    tool,
    backend: backend.kind,
    status: ticket.status,
    ...(ticket.chit_request_id !== undefined ? { chit_request_id: ticket.chit_request_id } : {}),
    ...(ticket.reason !== undefined ? { reason: ticket.reason } : {}),
  });
}

async function waitForApproval(
  backend: ApprovalBackend,
  request: ApprovalRequest,
  tool: string,
  options: AdminToolsOptions,
): Promise<ApprovalTicket> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const deadline = now() + timeoutMs;

  let ticket = await backend.requestApproval(request);
  if (ticket.status === "approved") return ticket;
  if (ticket.status === "denied" || ticket.status === "expired") {
    throw approvalDenied(tool, backend, ticket);
  }

  for (;;) {
    const decision = await backend.pollApproval(request, ticket);
    if (decision.chit_request_id !== undefined) {
      ticket = { ...ticket, chit_request_id: decision.chit_request_id };
    }
    if (decision.status === "approved") return decision;
    if (decision.status === "denied" || decision.status === "expired") {
      throw approvalDenied(tool, backend, decision);
    }
    const current = now();
    if (current >= deadline) {
      throw approvalDenied(
        tool,
        backend,
        ticket,
        `${tool} approval still pending after ${timeoutMs}ms; no change executed`,
      );
    }
    await sleep(Math.max(1, Math.min(pollIntervalMs, deadline - current)));
  }
}

function approvalView(
  backend: ApprovalBackend,
  ticket: ApprovalTicket,
): { backend: string; status: "approved"; chit_request_id?: string } {
  return {
    backend: backend.kind,
    status: "approved",
    ...(ticket.chit_request_id !== undefined ? { chit_request_id: ticket.chit_request_id } : {}),
  };
}

export function registerAdminTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: AdminToolsOptions = {},
): void {
  let client = options.client;
  const getClient = (): NodeRedClient => {
    client ??= clientFromEnv();
    return client;
  };
  const cache = options.cache ?? createPaletteCache(options);
  const getCache = (): PaletteCache => cache;
  const getBackend = (): ApprovalBackend => options.backend ?? approvalBackendFromEnv();

  adminTool(
    registrar,
    "install_module",
    "Install a Node-RED node module via POST /nodes (optional version) and invalidate the palette cache on success. Requires admin tier and approval. The call waits for npm install to finish: under Longhorn-backed /data this can take minutes, so no short timeout is applied.",
    {
      module: moduleNameSchema.describe("npm package name to install"),
      version: versionSchema.optional().describe("optional npm version or range to install"),
    },
    (args) =>
      invoke(async () => {
        const backend = getBackend();
        const boundArgs: Record<string, unknown> = { module: args.module };
        if (args.version !== undefined) boundArgs.version = args.version;
        // install_module does not read flows; base_rev is empty and the approval binds tool+args.
        const request = adminRequest("install_module", boundArgs, "", `install module ${args.module}`);
        const ticket = await waitForApproval(backend, request, "install_module", options);
        await getClient().installModule(args.module, args.version);
        getCache().invalidate();
        return {
          tool: "install_module",
          module: args.module,
          ...(args.version !== undefined ? { version: args.version } : {}),
          installed: true,
          approval: approvalView(backend, ticket),
        };
      }),
  );

  adminTool(
    registrar,
    "remove_module",
    "Remove a Node-RED node module only when zero active nodes use any of its types; refuses with ERR_SCHEMA_VALIDATION naming the blocking node ids otherwise. Requires admin tier and approval, and invalidates the palette cache on success.",
    { module: moduleNameSchema.describe("installed npm package name to remove") },
    (args) =>
      invoke(async () => {
        const adminClient = getClient();
        const nodeSets = await adminClient.getNodes();
        const types = [
          ...new Set(
            nodeSets
              .filter((set) => set.module === args.module || set.id === args.module)
              .flatMap((set) =>
                Array.isArray(set.types)
                  ? set.types.filter((type): type is string => typeof type === "string")
                  : [],
              ),
          ),
        ];
        const live = await adminClient.getFlows();
        const typeSet = new Set(types);
        const blocking = blockingNodeIds(live.flows, typeSet);
        if (blocking.length > 0) {
          throw new McpError(
            "ERR_SCHEMA_VALIDATION",
            `cannot remove module "${args.module}": ${blocking.length} active node(s) still use its types`,
            { module: args.module, types, blocking_node_ids: blocking },
          );
        }
        const backend = getBackend();
        const request = adminRequest(
          "remove_module",
          { module: args.module },
          live.rev,
          `remove module ${args.module}`,
        );
        const ticket = await waitForApproval(backend, request, "remove_module", options);
        // Re-check after approval so nodes added during the wait cannot be orphaned.
        const current = await adminClient.getFlows();
        const blockingAfter = blockingNodeIds(current.flows, typeSet);
        if (blockingAfter.length > 0) {
          throw new McpError(
            "ERR_SCHEMA_VALIDATION",
            `cannot remove module "${args.module}": ${blockingAfter.length} active node(s) still use its types`,
            { module: args.module, types, blocking_node_ids: blockingAfter },
          );
        }
        await adminClient.removeModule(args.module);
        getCache().invalidate();
        return {
          tool: "remove_module",
          module: args.module,
          removed: true,
          types,
          approval: approvalView(backend, ticket),
        };
      }),
  );

  adminTool(
    registrar,
    "set_runtime_state",
    `Start or stop the Node-RED flow runtime via POST /flows/state. Requires admin tier and approval. WARNING: ${RUNTIME_STATE_WARNING}`,
    { state: z.enum(["start", "stop"]).describe("target runtime state") },
    (args) =>
      invoke(async () => {
        const backend = getBackend();
        // set_runtime_state does not read flows; base_rev is empty and the approval binds tool+args.
        const request = adminRequest(
          "set_runtime_state",
          { state: args.state },
          "",
          `set runtime state ${args.state}`,
        );
        const ticket = await waitForApproval(backend, request, "set_runtime_state", options);
        const result = await getClient().setRuntimeState(args.state);
        return {
          tool: "set_runtime_state",
          state: result.state,
          approval: approvalView(backend, ticket),
          warning: RUNTIME_STATE_WARNING,
        };
      }),
  );
}
