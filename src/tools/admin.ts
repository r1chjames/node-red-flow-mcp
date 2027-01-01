import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { approvalBindingHash, canonicalJson } from "../chit/client.js";
import {
  claimApprovalSettlement,
  releaseApprovalSettlement,
  sharedPendingApprovalStore,
  ticketFromRecord,
  waitForApprovalDecision,
  type PendingApprovalRecord,
  type PendingApprovalStore,
} from "../deploy/approvals.js";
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
  /** Persisted pending approvals; defaults to the shared store. */
  pendingStore?: PendingApprovalStore;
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

const requestIdSchema = z
  .string()
  .min(1)
  .optional()
  .describe("resume a pending approval request returned by an earlier call, passing the same arguments");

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
  const getPendingStore = (): PendingApprovalStore => options.pendingStore ?? sharedPendingApprovalStore();

  async function settleAdminAction(input: {
    backend: ApprovalBackend;
    pendingStore: PendingApprovalStore;
    record: PendingApprovalRecord;
    ticket: ApprovalTicket;
    run: (record: PendingApprovalRecord) => Promise<Record<string, unknown>>;
  }): Promise<Record<string, unknown>> {
    if (!claimApprovalSettlement(input.record.request_id)) {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `${input.record.tool} approval request ${input.record.request_id} is already being settled`,
        { tool: input.record.tool, request_id: input.record.request_id },
      );
    }
    try {
      return await settleAdminDecision(input);
    } finally {
      releaseApprovalSettlement(input.record.request_id);
    }
  }

  async function settleAdminDecision(input: {
    backend: ApprovalBackend;
    pendingStore: PendingApprovalStore;
    record: PendingApprovalRecord;
    ticket: ApprovalTicket;
    run: (record: PendingApprovalRecord) => Promise<Record<string, unknown>>;
  }): Promise<Record<string, unknown>> {
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const outcome = await waitForApprovalDecision({
      backend: input.backend,
      request: input.record.request,
      ticket: input.ticket,
      timeoutMs: options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      now,
      sleep,
    });
    let record = input.record;
    if (outcome.status === "pending") {
      if (
        outcome.ticket.chit_request_id !== undefined &&
        outcome.ticket.chit_request_id !== record.chit_request_id
      ) {
        record = {
          ...record,
          chit_request_id: outcome.ticket.chit_request_id,
          updated_at: new Date(now()).toISOString(),
        };
      }
      input.pendingStore.save(record);
      return {
        tool: record.tool,
        status: "pending",
        request_id: record.request_id,
        approval: {
          backend: input.backend.kind,
          status: "pending",
          ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
        },
      };
    }
    if (outcome.status === "denied" || outcome.status === "expired") {
      input.pendingStore.delete(record.request_id);
      throw approvalDenied(record.tool, input.backend, outcome.ticket);
    }
    input.pendingStore.delete(record.request_id);
    const payload = await input.run(record);
    return { ...payload, tool: record.tool, approval: approvalView(input.backend, outcome.ticket) };
  }

  async function runAdminAction(input: {
    tool: string;
    args: Record<string, unknown>;
    baseRev: string;
    note: string;
    context: ServerContext;
    requestId?: string;
    types?: string[];
    run: (record: PendingApprovalRecord) => Promise<Record<string, unknown>>;
  }): Promise<Record<string, unknown>> {
    const backend = getBackend();
    const pendingStore = getPendingStore();
    if (input.requestId !== undefined) {
      const existing = pendingStore.get(input.requestId);
      if (!existing) {
        throw new McpError(
          "ERR_SCHEMA_VALIDATION",
          `${input.tool} approval request ${input.requestId} not found`,
          {
            tool: input.tool,
            request_id: input.requestId,
          },
        );
      }
      if (existing.tool !== input.tool) {
        throw new McpError(
          "ERR_SCHEMA_VALIDATION",
          `approval request ${input.requestId} was created for ${existing.tool}, not ${input.tool}`,
          { tool: input.tool, request_id: input.requestId, created_for: existing.tool },
        );
      }
      if (existing.owner !== input.context.identity.client) {
        throw new McpError(
          "ERR_TIER_FORBIDDEN",
          `${input.tool} approval request ${input.requestId} is owned by another client`,
          { tool: input.tool, request_id: input.requestId },
        );
      }
      if (existing.backend !== backend.kind) {
        throw new McpError(
          "ERR_APPROVAL_DENIED",
          `${input.tool} approval request ${input.requestId} was created with ${existing.backend} approval backend; refusing to settle with ${backend.kind} backend`,
          {
            tool: input.tool,
            request_id: input.requestId,
            created_backend: existing.backend,
            current_backend: backend.kind,
          },
        );
      }
      if (canonicalJson(existing.args) !== canonicalJson(input.args)) {
        throw new McpError(
          "ERR_SCHEMA_VALIDATION",
          `${input.tool} approval request ${input.requestId} was created for different arguments`,
          { tool: input.tool, request_id: input.requestId },
        );
      }
      return settleAdminAction({
        backend,
        pendingStore,
        record: existing,
        ticket: ticketFromRecord(existing),
        run: input.run,
      });
    }
    const requestId = randomUUID();
    const request: ApprovalRequest = {
      deploy_id: `admin-${input.tool}-${requestId}`,
      binding_hash: approvalBindingHash({
        diff: { tool: input.tool, args: input.args },
        base_rev: input.baseRev,
        deployment_type: "admin",
      }),
      base_rev: input.baseRev,
      deployment_type: "admin",
      note: input.note,
      caller: input.context.identity.client,
      diff_summary: `${input.tool} ${canonicalJson(input.args)}`,
      affected_tabs: [],
      protected: false,
    };
    const initial = await backend.requestApproval(request);
    if (initial.status === "denied" || initial.status === "expired") {
      throw approvalDenied(input.tool, backend, initial);
    }
    const nowIso = new Date((options.now ?? Date.now)()).toISOString();
    const record: PendingApprovalRecord = {
      request_id: requestId,
      owner: input.context.identity.client,
      tool: input.tool,
      backend: backend.kind,
      args: input.args,
      request,
      ...(input.types !== undefined ? { types: input.types } : {}),
      ...(initial.chit_request_id !== undefined ? { chit_request_id: initial.chit_request_id } : {}),
      created_at: nowIso,
      updated_at: nowIso,
    };
    if (initial.status === "pending") pendingStore.save(record);
    return settleAdminAction({ backend, pendingStore, record, ticket: initial, run: input.run });
  }

  adminTool(
    registrar,
    "install_module",
    'Install a Node-RED node module via POST /nodes (optional version) and invalidate the palette cache on success. Requires admin tier and approval. The call waits for npm install to finish: under Longhorn-backed /data this can take minutes, so no short timeout is applied. When approval is still pending at the timeout it returns {status:"pending", request_id, approval} with nothing installed; call again with the same arguments plus request_id to resume the same approval request.',
    {
      module: moduleNameSchema.describe("npm package name to install"),
      version: versionSchema.optional().describe("optional npm version or range to install"),
      request_id: requestIdSchema,
    },
    (args, context) =>
      invoke(async () => {
        const boundArgs: Record<string, unknown> = { module: args.module };
        if (args.version !== undefined) boundArgs.version = args.version;
        return runAdminAction({
          tool: "install_module",
          args: boundArgs,
          // install_module does not read flows; base_rev is empty and the approval binds tool+args.
          baseRev: "",
          note: `install module ${args.module}`,
          context,
          ...(args.request_id !== undefined ? { requestId: args.request_id } : {}),
          run: async () => {
            await getClient().installModule(args.module, args.version);
            getCache().invalidate();
            return {
              module: args.module,
              ...(args.version !== undefined ? { version: args.version } : {}),
              installed: true,
            };
          },
        });
      }),
  );

  adminTool(
    registrar,
    "remove_module",
    'Remove a Node-RED node module only when zero active nodes use any of its types; refuses with ERR_SCHEMA_VALIDATION naming the blocking node ids otherwise. Requires admin tier and approval, and invalidates the palette cache on success. When approval is still pending at the timeout it returns {status:"pending", request_id, approval} with nothing removed; call again with the same arguments plus request_id to resume the same approval request.',
    {
      module: moduleNameSchema.describe("installed npm package name to remove"),
      request_id: requestIdSchema,
    },
    (args, context) =>
      invoke(async () => {
        const adminClient = getClient();
        const removeAfterApproval = async (record: PendingApprovalRecord) => {
          if (record.types === undefined) {
            throw new McpError(
              "ERR_SCHEMA_VALIDATION",
              `remove_module approval request ${record.request_id} has no recorded module types; start a new remove_module request`,
              { tool: "remove_module", request_id: record.request_id },
            );
          }
          const types = record.types;
          // Re-check after approval so nodes added during the wait cannot be orphaned.
          const current = await adminClient.getFlows();
          const blockingAfter = blockingNodeIds(current.flows, new Set(types));
          if (blockingAfter.length > 0) {
            throw new McpError(
              "ERR_SCHEMA_VALIDATION",
              `cannot remove module "${args.module}": ${blockingAfter.length} active node(s) still use its types`,
              { module: args.module, types, blocking_node_ids: blockingAfter },
            );
          }
          await adminClient.removeModule(args.module);
          getCache().invalidate();
          return { module: args.module, removed: true, types };
        };
        if (args.request_id !== undefined) {
          return runAdminAction({
            tool: "remove_module",
            args: { module: args.module },
            baseRev: "",
            note: `remove module ${args.module}`,
            context,
            requestId: args.request_id,
            run: removeAfterApproval,
          });
        }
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
        return runAdminAction({
          tool: "remove_module",
          args: { module: args.module },
          baseRev: live.rev,
          note: `remove module ${args.module}`,
          context,
          types,
          run: removeAfterApproval,
        });
      }),
  );

  adminTool(
    registrar,
    "set_runtime_state",
    `Start or stop the Node-RED flow runtime via POST /flows/state. Requires admin tier and approval. WARNING: ${RUNTIME_STATE_WARNING} When approval is still pending at the timeout it returns {status:"pending", request_id, approval} with nothing changed; call again with the same arguments plus request_id to resume the same approval request.`,
    { state: z.enum(["start", "stop"]).describe("target runtime state"), request_id: requestIdSchema },
    (args, context) =>
      invoke(async () => {
        return runAdminAction({
          tool: "set_runtime_state",
          args: { state: args.state },
          // set_runtime_state does not read flows; base_rev is empty and the approval binds tool+args.
          baseRev: "",
          note: `set runtime state ${args.state}`,
          context,
          ...(args.request_id !== undefined ? { requestId: args.request_id } : {}),
          run: async () => {
            const result = await getClient().setRuntimeState(args.state);
            return { state: result.state, warning: RUNTIME_STATE_WARNING };
          },
        });
      }),
  );
}
