import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import { NodeRedDeployExecutor, type DeployExecutorClient } from "../deploy/executor.js";
import {
  approvalBackendFromEnv,
  awaitDeploy,
  DeployStateStore,
  draftDeploy,
  type ApprovalBackend,
  type DeploymentType,
  type Executor,
} from "../deploy/state.js";
import type { FlowSource } from "../draft/session.js";
import { getSharedDraftStore, type DraftStore } from "../draft/store.js";
import { McpError } from "../errors.js";
import { PaletteCache, type PaletteSource, type SchemaSourceLike } from "../palette/cache.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { SnapshotStore } from "../snapshots/store.js";
import { getSharedCommsClient, type CommsClientLike } from "./comms.js";
import { clientFromEnv, invoke } from "./inspect.js";

export interface DeployToolsOptions {
  /** Override the draft store (tests); defaults to the shared draft store. */
  store?: DraftStore;
  /** Read-only live flow source for rev/preview/validation; defaults to NODERED_URL/NODERED_TOKEN. */
  client?: FlowSource;
  /** Override the palette schema source used to validate drafts (tests). */
  schemas?: SchemaSourceLike;
  /** Shared palette cache invalidated by admin install/remove; defaults to one tied to `client`. */
  cache?: PaletteCache;
  stateStore?: DeployStateStore;
  backend?: ApprovalBackend;
  executor?: Executor;
  /** Deploy-time Node-RED client for the default executor (tests); defaults to clientFromEnv(). */
  deployClient?: DeployExecutorClient;
  /** Snapshot store for the default executor; defaults to a lazily constructed SnapshotStore. */
  snapshotStore?: SnapshotStore | (() => SnapshotStore);
  /** /comms client for the post-deploy health watch; defaults to the shared comms client. */
  comms?: CommsClientLike | (() => CommsClientLike);
  /** Post-deploy /comms watch window in ms for the default executor; 0 disables the watch. */
  healthWatchMs?: number;
  healthPollIntervalMs?: number;
  healthConnectTimeoutMs?: number;
  /** Protected tab ids; defaults to the #31 env/file allowlist. */
  protectedFlows?: () => Set<string>;
  now?: () => number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

let sharedStateStore: DeployStateStore | undefined;

function getSharedStateStore(): DeployStateStore {
  sharedStateStore ??= new DeployStateStore();
  return sharedStateStore;
}

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function deployTool<S extends z.ZodRawShape>(
  registrar: ToolRegistrar,
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>, context: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = z.object(shape);
  registrar.registerTool({
    name,
    description,
    tier: "deploy",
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

export function registerDeployTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: DeployToolsOptions = {},
): void {
  const getDraftStore = (): DraftStore => options.store ?? getSharedDraftStore();
  const getFlowSource = (): FlowSource => options.client ?? clientFromEnv();

  let schemas = options.schemas;
  const getSchemas = (): SchemaSourceLike => {
    if (schemas) return schemas;
    if (options.cache) {
      schemas = options.cache;
      return schemas;
    }
    const resolved = (options.client ?? clientFromEnv()) as FlowSource & Partial<PaletteSource>;
    if (typeof resolved.getNodes !== "function" || typeof resolved.getNodesHtml !== "function") {
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        "palette schemas cannot be loaded: a palette-capable Node-RED client is required to validate a draft",
        {},
      );
    }
    schemas = new PaletteCache({ source: resolved as PaletteSource });
    return schemas;
  };
  const getStateStore = (): DeployStateStore => options.stateStore ?? getSharedStateStore();
  const getBackend = (): ApprovalBackend => options.backend ?? approvalBackendFromEnv();
  const protectedFlows = options.protectedFlows ?? (() => protectedFlowsFromEnv());
  const getExecutor = (): Executor => {
    if (options.executor) return options.executor;
    // The wired auto-rollback restore (issue #75) must see the same protected-flow
    // allowlist and approval backend as the deploy path (invariant 8); without them
    // rollbackFlows falls back to the env/file allowlist, which fails closed.
    return new NodeRedDeployExecutor({
      client: options.deployClient ?? clientFromEnv(),
      snapshotStore: options.snapshotStore ?? (() => new SnapshotStore()),
      comms: options.comms ?? (() => getSharedCommsClient()),
      backend: getBackend(),
      protectedFlows,
      ...(options.healthWatchMs !== undefined ? { healthWatchMs: options.healthWatchMs } : {}),
      ...(options.healthPollIntervalMs !== undefined
        ? { healthPollIntervalMs: options.healthPollIntervalMs }
        : {}),
      ...(options.healthConnectTimeoutMs !== undefined
        ? { healthConnectTimeoutMs: options.healthConnectTimeoutMs }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    });
  };
  const deps = () => ({
    draftStore: getDraftStore(),
    client: getFlowSource(),
    stateStore: getStateStore(),
    backend: getBackend(),
    executor: getExecutor(),
    schemas: getSchemas(),
    protectedFlows,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  });

  deployTool(
    registrar,
    "draft_deploy",
    'Re-validate a staged draft against live flows (hard errors refuse), bind the approval request to the diff/base_rev/deployment_type hash, and create a pending deploy. Returns {deploy_id, status:"pending", chit_request_id?, preview}; nothing is deployed until await_deploy.',
    {
      draft_id: z.string().min(1).describe("draft id returned by draft_begin"),
      deployment_type: z
        .enum(["nodes", "flows", "full"])
        .optional()
        .describe("deployment scope: nodes, flows or full; defaults to nodes"),
      note: z.string().min(1).max(500).describe("caller note recorded with the deploy"),
    },
    (args, context) =>
      invoke(() =>
        draftDeploy(
          {
            draft_id: args.draft_id,
            ownerClient: context.identity.client,
            callerTier: context.identity.tier,
            deployment_type: args.deployment_type as DeploymentType | undefined,
            note: args.note,
          },
          deps(),
        ),
      ),
  );

  deployTool(
    registrar,
    "await_deploy",
    "Long-poll a pending deploy for approval and execute it once on approval. Returns pending at the timeout boundary; denied or expired approvals return ERR_APPROVAL_DENIED; terminal deploys are idempotent and never execute twice.",
    {
      deploy_id: z.string().min(1).describe("deploy id returned by draft_deploy"),
      timeout_s: z
        .number()
        .int()
        .min(1)
        .max(600)
        .optional()
        .describe("max seconds to poll before returning pending; defaults to 25, max 600"),
    },
    (args, context) =>
      invoke(() =>
        awaitDeploy(
          {
            deploy_id: args.deploy_id,
            ownerClient: context.identity.client,
            ...(args.timeout_s !== undefined ? { timeout_s: args.timeout_s } : {}),
          },
          deps(),
        ),
      ),
  );
}
