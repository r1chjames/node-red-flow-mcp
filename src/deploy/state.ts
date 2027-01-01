import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalBindingHash,
  chitClientFromEnv,
  type ChitGatewayClient,
  type ChitRequestStatus,
} from "../chit/client.js";
import { anyProtectedFlowNode, protectedFlows as protectedFlowsFromEnv } from "../config/protected.js";
import { computeDraftDiff, credentialChangeDigest, stripCredentialValues } from "../diff/diff.js";
import type { FlowSource } from "../draft/session.js";
import type { DraftStore } from "../draft/store.js";
import type { Draft } from "../draft/types.js";
import { McpError } from "../errors.js";
import { schemaMapForFlows, type SchemaSourceLike } from "../palette/cache.js";
import type { NodeSchemaLike } from "../validate/types.js";
import { shutdown } from "../shutdown.js";
import { tierAllows, type Tier } from "../tiers.js";
import { validateDraft } from "../validate/validate.js";

export type DeploymentType = "nodes" | "flows" | "full";
export type DeployStatus = "pending" | "executed" | "failed" | "denied" | "expired";
export type ApprovalBackendKind = "none" | "chit";

export const DEFAULT_AWAIT_TIMEOUT_S = 25;
export const MAX_AWAIT_TIMEOUT_S = 600;
export const DEFAULT_POLL_INTERVAL_MS = 1000;

const DEPLOY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A protected-flow note must flag the change explicitly (invariant 8). */
export const PROTECTED_NOTE_FLAG = /\bprotected\b/i;
const DEPLOY_STATUSES: readonly DeployStatus[] = ["pending", "executed", "failed", "denied", "expired"];
const DEPLOYMENT_TYPES: readonly DeploymentType[] = ["nodes", "flows", "full"];
/** Records persisted before `reload` was removed still load; nothing creates them again. */
const LOADABLE_DEPLOYMENT_TYPES: readonly string[] = [...DEPLOYMENT_TYPES, "reload"];
const DEPLOY_APPROVAL_MODES: readonly ApprovalBackendKind[] = ["none", "chit"];
let tmpCounter = 0;

export interface DeployPreview {
  base_rev: string;
  changed: boolean;
  totals: { added: number; modified: number; removed: number };
  flows: Array<{
    flow_id: string;
    label: string;
    type: string;
    changed: boolean;
    protected: boolean;
    lines: string[];
    added: string[];
    modified: string[];
    removed: string[];
  }>;
}

export interface DeployHealthWatch {
  skipped?: boolean;
  reason?: string;
  watched_ms?: number;
  errors?: unknown[];
}

export interface ExecutorResult {
  snapshot_id?: string;
  rev_after?: string;
  health_watch?: DeployHealthWatch;
}

export interface DeployState {
  deploy_id: string;
  status: DeployStatus;
  owner: string;
  draft_id: string;
  base_rev: string;
  deployment_type: DeploymentType;
  note?: string;
  binding_hash: string;
  backend: ApprovalBackendKind;
  chit_request_id?: string;
  protected_flow: boolean;
  protected_tabs: string[];
  preview: DeployPreview;
  created_at: string;
  updated_at: string;
  executed_at?: string;
  snapshot_id?: string;
  rev_after?: string;
  health_watch?: DeployHealthWatch;
  health_verified?: boolean;
  error?: string;
  reason?: string;
}

export interface ApprovalRequest {
  deploy_id: string;
  binding_hash: string;
  base_rev: string;
  deployment_type: DeploymentType | "admin";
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

/** Credential-free one-line summary of what changed, for the approver. */
export function approvalDiffSummary(
  totals: { added: number; modified: number; removed: number },
  tabs: string[],
): string {
  const base = `${totals.added} added, ${totals.modified} modified, ${totals.removed} removed`;
  return tabs.length > 0 ? `${base} (${tabs.join(", ")})` : base;
}

export type ApprovalState = "pending" | "approved" | "denied" | "expired";

export interface ApprovalTicket {
  status: ApprovalState;
  chit_request_id?: string;
  reason?: string;
}

/** Strategy interface: v1 defaults to `none`, Chit is a config flip to `chit`. */
export interface ApprovalBackend {
  readonly kind: ApprovalBackendKind;
  requestApproval(request: ApprovalRequest): Promise<ApprovalTicket>;
  pollApproval(request: ApprovalRequest, ticket: ApprovalTicket): Promise<ApprovalTicket>;
}

/** v1 default (decision #4): approval is the deploy tier + validation; execute on first poll. */
export class NoneApprovalBackend implements ApprovalBackend {
  readonly kind = "none" as const;

  async requestApproval(): Promise<ApprovalTicket> {
    return { status: "pending" };
  }

  async pollApproval(): Promise<ApprovalTicket> {
    return { status: "approved" };
  }
}

function fromChitStatus(status: ChitRequestStatus, requestId: string, reason?: string): ApprovalTicket {
  const ticket: ApprovalTicket = { status, chit_request_id: requestId };
  if (reason !== undefined) ticket.reason = reason;
  return ticket;
}

/** Refuse an approval bound to a different hash than the request (issue #90). */
function checkApprovalBinding(
  request: ApprovalRequest,
  chitRequestId: string,
  bindingHash: string | undefined,
): void {
  if (bindingHash === undefined || bindingHash === request.binding_hash) return;
  throw new McpError(
    "ERR_APPROVAL_DENIED",
    `chit gateway approval ${chitRequestId} is bound to ${bindingHash}, not the requested ${request.binding_hash}; refusing`,
    {
      chit_request_id: chitRequestId,
      expected_binding_hash: request.binding_hash,
      received_binding_hash: bindingHash,
    },
  );
}

export class ChitApprovalBackend implements ApprovalBackend {
  readonly kind = "chit" as const;
  private readonly client: ChitGatewayClient;

  constructor(client: ChitGatewayClient) {
    this.client = client;
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalTicket> {
    const created = await this.client.requestAction(request);
    checkApprovalBinding(request, created.request_id, created.binding_hash);
    return fromChitStatus(created.status, created.request_id);
  }

  async pollApproval(request: ApprovalRequest, ticket: ApprovalTicket): Promise<ApprovalTicket> {
    const requestId = ticket.chit_request_id ?? request.deploy_id;
    const result = await this.client.pollStatus(requestId);
    checkApprovalBinding(request, result.request_id, result.binding_hash);
    return fromChitStatus(result.status, result.request_id, result.reason);
  }
}

export function approvalBackendFromEnv(env: NodeJS.ProcessEnv = process.env): ApprovalBackend {
  const mode = (env.DEPLOY_APPROVAL?.trim().toLowerCase() || "none") as string;
  if (mode === "none") return new NoneApprovalBackend();
  if (mode === "chit") return new ChitApprovalBackend(chitClientFromEnv(env));
  throw new Error('node-red-flow-mcp: DEPLOY_APPROVAL must be "none" or "chit"');
}

export interface ExecutorContext {
  deploy: DeployState;
  draft: Draft;
}

/** Execution seam: snapshot→POST→/comms watch lives in src/deploy/executor.ts (#24). */
export interface Executor {
  execute(context: ExecutorContext): Promise<ExecutorResult | void>;
}

/** Placeholder executor for unit tests that only exercise the approval state machine. */
export class NoopExecutor implements Executor {
  async execute(context: ExecutorContext): Promise<void> {
    void context;
  }
}

export function deployStateDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DEPLOY_STATE_DIR?.trim();
  return configured || join(tmpdir(), "node-red-flow-mcp", "deploys");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDeployId(value: string): boolean {
  return DEPLOY_ID_RE.test(value);
}

function isValidDeploymentType(value: unknown): value is DeploymentType {
  return typeof value === "string" && (DEPLOYMENT_TYPES as readonly string[]).includes(value);
}

function isValidDateString(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalHealthWatch(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (value.skipped !== undefined && typeof value.skipped !== "boolean") return false;
  if (value.reason !== undefined && typeof value.reason !== "string") return false;
  if (value.watched_ms !== undefined && typeof value.watched_ms !== "number") return false;
  if (value.errors !== undefined && !Array.isArray(value.errors)) return false;
  return true;
}

function isValidPreview(value: unknown): value is DeployPreview {
  if (!isRecord(value)) return false;
  if (typeof value.base_rev !== "string") return false;
  if (typeof value.changed !== "boolean") return false;
  if (!isRecord(value.totals)) return false;
  if (
    typeof value.totals.added !== "number" ||
    typeof value.totals.modified !== "number" ||
    typeof value.totals.removed !== "number"
  ) {
    return false;
  }
  if (!Array.isArray(value.flows)) return false;
  return value.flows.every((flow) => {
    if (!isRecord(flow)) return false;
    if (typeof flow.flow_id !== "string" || typeof flow.label !== "string") return false;
    if (typeof flow.type !== "string" || typeof flow.changed !== "boolean") return false;
    if (!Array.isArray(flow.lines) || !flow.lines.every((line) => typeof line === "string")) return false;
    for (const key of ["added", "modified", "removed"] as const) {
      const list = flow[key];
      if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return false;
    }
    return true;
  });
}

function isValidDeploy(value: unknown, expectedId: string): value is DeployState {
  if (!isRecord(value)) return false;
  if (value.deploy_id !== expectedId) return false;
  if (typeof value.status !== "string" || !(DEPLOY_STATUSES as readonly string[]).includes(value.status)) {
    return false;
  }
  if (typeof value.owner !== "string" || value.owner === "") return false;
  if (typeof value.draft_id !== "string" || typeof value.base_rev !== "string") return false;
  if (
    typeof value.deployment_type !== "string" ||
    !LOADABLE_DEPLOYMENT_TYPES.includes(value.deployment_type)
  ) {
    return false;
  }
  if (typeof value.binding_hash !== "string" || value.binding_hash === "") return false;
  if (
    typeof value.backend !== "string" ||
    !(DEPLOY_APPROVAL_MODES as readonly string[]).includes(value.backend)
  ) {
    return false;
  }
  if (typeof value.protected_flow !== "boolean") return false;
  if (!Array.isArray(value.protected_tabs) || !value.protected_tabs.every((id) => typeof id === "string")) {
    return false;
  }
  if (!isValidPreview(value.preview)) return false;
  if (!isValidDateString(value.created_at) || !isValidDateString(value.updated_at)) return false;
  if (!isOptionalString(value.note) || !isOptionalString(value.chit_request_id)) return false;
  if (!isOptionalString(value.executed_at) || !isOptionalString(value.error)) return false;
  if (!isOptionalString(value.reason)) return false;
  if (!isOptionalString(value.snapshot_id) || !isOptionalString(value.rev_after)) return false;
  if (!isOptionalHealthWatch(value.health_watch)) return false;
  if (value.health_verified !== undefined && typeof value.health_verified !== "boolean") return false;
  return true;
}

export interface DeployStateStoreOptions {
  dir?: string;
}

/**
 * Persists pending and terminal deploy records one file per deploy_id, using the
 * same directory (0700), file (0600), O_NOFOLLOW and atomic-rename hardening as
 * the draft store so pending deploys survive restarts.
 */
export class DeployStateStore {
  private readonly dir: string;
  private readonly records = new Map<string, DeployState>();
  private readonly inFlight = new Map<string, Promise<DeployState>>();

  constructor(options: DeployStateStoreOptions = {}) {
    this.dir = options.dir ?? deployStateDirFromEnv();
    this.ensureDir();
    this.loadExisting();
  }

  private filePath(deployId: string): string {
    return join(this.dir, `${deployId}.json`);
  }

  private ensureDir(): void {
    let stats;
    try {
      stats = lstatSync(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      stats = lstatSync(this.dir);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`deploy state dir "${this.dir}" is not a regular directory`);
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`deploy state dir "${this.dir}" is not owned by uid ${uid}`);
    }
    if ((stats.mode & 0o777) !== 0o700) chmodSync(this.dir, 0o700);
  }

  private loadExisting(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const deployId = name.slice(0, -".json".length);
      if (!isValidDeployId(deployId)) continue;
      const path = join(this.dir, name);
      try {
        const stats = lstatSync(path);
        if (!stats.isFile() || stats.isSymbolicLink()) {
          unlinkSync(path);
          continue;
        }
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!isValidDeploy(parsed, deployId)) {
          this.removeFile(deployId);
          continue;
        }
        this.records.set(deployId, parsed);
      } catch {
        this.removeFile(deployId);
      }
    }
  }

  private removeFile(deployId: string): void {
    try {
      unlinkSync(this.filePath(deployId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // best-effort removal; the record is absent from memory either way
      }
    }
  }

  private writeFile(record: DeployState): void {
    if (!isValidDeployId(record.deploy_id)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `invalid deploy_id "${record.deploy_id}"`, {
        deploy_id: record.deploy_id,
      });
    }
    this.ensureDir();
    const finalPath = this.filePath(record.deploy_id);
    try {
      const existing = lstatSync(finalPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`refusing to write deploy state through non-regular file "${finalPath}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tmpPath = join(this.dir, `.${record.deploy_id}.${process.pid}.${Date.now()}.${tmpCounter++}.tmp`);
    try {
      const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(tmpPath, flags, 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeSync(fd, JSON.stringify(record, null, 2));
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
  }

  get(deployId: string): DeployState | undefined {
    const record = this.records.get(deployId);
    return record === undefined ? undefined : structuredClone(record);
  }

  save(record: DeployState): void {
    this.writeFile(record);
    this.records.set(record.deploy_id, structuredClone(record));
  }

  /** Serialises execution for one deploy_id so concurrent awaits never run the executor twice. */
  runExecution(deployId: string, task: () => Promise<DeployState>): Promise<DeployState> {
    const existing = this.inFlight.get(deployId);
    if (existing) return existing;
    const promise = task().finally(() => {
      this.inFlight.delete(deployId);
    });
    this.inFlight.set(deployId, promise);
    return promise;
  }
}

export interface DeployDeps {
  draftStore: DraftStore;
  client: FlowSource;
  stateStore: DeployStateStore;
  backend: ApprovalBackend;
  executor: Executor;
  /** Palette schema source: deploys refuse to run when schemas cannot be loaded. */
  schemas: SchemaSourceLike;
  protectedFlows?: () => Set<string>;
  now?: () => number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface DraftDeployInput {
  draft_id: string;
  ownerClient: string;
  callerTier?: Tier;
  deployment_type?: DeploymentType;
  note: string;
}

export interface DraftDeployResult {
  deploy_id: string;
  status: "pending";
  chit_request_id?: string;
  protected_flow: boolean;
  preview: DeployPreview;
}

export interface AwaitDeployInput {
  deploy_id: string;
  ownerClient: string;
  timeout_s?: number;
}

export interface AwaitDeployResult {
  deploy_id: string;
  status: DeployStatus;
  chit_request_id?: string;
  protected_flow?: boolean;
  executed_at?: string;
  snapshot_id?: string;
  rev_after?: string;
  health_watch?: DeployHealthWatch;
  health_verified?: boolean;
  error?: string;
  reason?: string;
}

function buildPreview(draft: Draft, liveFlows: Draft["flows"], protectedIds: Set<string>): DeployPreview {
  const diff = computeDraftDiff(liveFlows, draft.flows, draft.base_rev);
  return {
    base_rev: diff.base_rev,
    changed: diff.changed,
    totals: diff.totals,
    flows: diff.flows.map((flow) => ({
      flow_id: flow.flow_id,
      label: flow.label,
      type: flow.type,
      changed: flow.changed,
      protected: anyProtectedFlowNode(
        [
          draft.flows.find((node) => node.id === flow.flow_id),
          liveFlows.find((node) => node.id === flow.flow_id),
          { id: flow.flow_id, label: flow.label },
        ],
        protectedIds,
      ),
      lines: flow.lines,
      added: flow.added.map((node) => node.id),
      modified: flow.modified.map((node) => node.id),
      removed: flow.removed.map((node) => node.id),
    })),
  };
}

function pendingResult(record: DeployState): AwaitDeployResult {
  return {
    deploy_id: record.deploy_id,
    status: record.status,
    ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
    protected_flow: record.protected_flow,
  };
}

function approvalDeniedError(record: DeployState): McpError {
  return new McpError("ERR_APPROVAL_DENIED", `deploy ${record.deploy_id} approval ${record.status}`, {
    deploy_id: record.deploy_id,
    status: record.status,
    ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
  });
}

function failureMessage(error: unknown): string {
  if (error instanceof McpError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

async function deploySchemas(draft: Draft, deps: DeployDeps): Promise<Map<string, NodeSchemaLike>> {
  try {
    return await schemaMapForFlows(draft.flows, deps.schemas);
  } catch (error) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      `palette schemas could not be loaded for draft ${draft.draft_id}; refusing to validate and deploy without them: ${failureMessage(error)}`,
      { draft_id: draft.draft_id },
    );
  }
}

function settledResult(record: DeployState): AwaitDeployResult | undefined {
  if (record.status === "pending") return undefined;
  if (record.status === "denied" || record.status === "expired") throw approvalDeniedError(record);
  return {
    deploy_id: record.deploy_id,
    status: record.status,
    ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
    protected_flow: record.protected_flow,
    ...(record.executed_at !== undefined ? { executed_at: record.executed_at } : {}),
    ...(record.snapshot_id !== undefined ? { snapshot_id: record.snapshot_id } : {}),
    ...(record.rev_after !== undefined ? { rev_after: record.rev_after } : {}),
    ...(record.health_watch !== undefined ? { health_watch: record.health_watch } : {}),
    ...(record.health_verified !== undefined ? { health_verified: record.health_verified } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

export async function draftDeploy(input: DraftDeployInput, deps: DeployDeps): Promise<DraftDeployResult> {
  const draft = structuredClone(deps.draftStore.get(input.draft_id, input.ownerClient));
  const deploymentType = input.deployment_type ?? "nodes";
  if (!isValidDeploymentType(deploymentType)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `Unsupported deployment type "${String(deploymentType)}"`, {
      draft_id: input.draft_id,
    });
  }
  const live = await deps.client.getFlows();
  if (live.rev !== draft.base_rev) {
    throw new McpError(
      "ERR_STALE_REV",
      `live rev ${live.rev} differs from draft base_rev ${draft.base_rev}; call draft_rebase first`,
      { draft_id: draft.draft_id, base_rev: draft.base_rev, live_rev: live.rev },
    );
  }
  const removedFlows = live.flows.filter(
    (node) => (node.type === "tab" || node.type === "subflow") && !draft.flows.some((d) => d.id === node.id),
  );
  if (removedFlows.length > 0 && !tierAllows(input.callerTier ?? draft.owner.tier, "admin")) {
    const removedIds = removedFlows.map((node) => node.id);
    throw new McpError(
      "ERR_TIER_FORBIDDEN",
      `draft ${draft.draft_id} removes flow(s) [${removedIds.join(", ")}]; deleting flows requires tier "admin"`,
      {
        draft_id: draft.draft_id,
        required_tier: "admin",
        caller_tier: input.callerTier ?? draft.owner.tier,
        flow_ids: removedIds,
      },
    );
  }

  const protectedIds = deps.protectedFlows?.() ?? protectedFlowsFromEnv();
  const validation = validateDraft(draft, {
    base_flows: stripCredentialValues(live.flows),
    protectedFlows: protectedIds,
    schemas: await deploySchemas(draft, deps),
  });
  if (!validation.ok) {
    const first = validation.errors[0];
    throw new McpError(
      first?.code ?? "ERR_SCHEMA_VALIDATION",
      `draft ${draft.draft_id} failed validation: ${first?.message ?? "hard errors present"}`,
      { draft_id: draft.draft_id, errors: validation.errors },
    );
  }

  const protectedTabs = validation.blast_radius.protected_tabs;
  if (validation.blast_radius.protected_flow) {
    const tabsLabel = protectedTabs.join(", ");
    if (deps.backend.kind !== "chit") {
      throw new McpError(
        "ERR_PROTECTED_FLOW",
        `draft ${draft.draft_id} touches protected flow(s) [${tabsLabel}]; approval is mandatory and the Chit backend is disabled (DEPLOY_APPROVAL=none): edit the flow in the Node-RED editor, or enable Chit (DEPLOY_APPROVAL=chit)`,
        { draft_id: draft.draft_id, protected_tabs: protectedTabs, backend: deps.backend.kind },
      );
    }
    if (!PROTECTED_NOTE_FLAG.test(input.note)) {
      throw new McpError(
        "ERR_PROTECTED_FLOW",
        `draft ${draft.draft_id} touches protected flow(s) [${tabsLabel}]; flag explicitly in note (include "protected" and the reason) so Chit approval can be requested`,
        { draft_id: draft.draft_id, protected_tabs: protectedTabs, backend: deps.backend.kind },
      );
    }
  }

  const preview = buildPreview(draft, live.flows, protectedIds);
  const bindingHash = approvalBindingHash({
    // The binding hash must cover the raw diff, including secret field values; redaction is for output only.
    diff: computeDraftDiff(live.flows, draft.flows, draft.base_rev, { redact: false }),
    credential_digest: credentialChangeDigest(live.flows, draft.flows),
    base_rev: draft.base_rev,
    deployment_type: deploymentType,
  });
  const deployId = randomUUID();
  const changedTabs = preview.flows.filter((flow) => flow.changed).map((flow) => flow.label);
  const request: ApprovalRequest = {
    deploy_id: deployId,
    binding_hash: bindingHash,
    base_rev: draft.base_rev,
    deployment_type: deploymentType,
    note: input.note,
    caller: input.ownerClient,
    diff_summary: approvalDiffSummary(preview.totals, changedTabs),
    affected_tabs: changedTabs,
    protected: validation.blast_radius.protected_flow,
  };
  const ticket = await deps.backend.requestApproval(request);
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const record: DeployState = {
    deploy_id: deployId,
    status: "pending",
    owner: input.ownerClient,
    draft_id: draft.draft_id,
    base_rev: draft.base_rev,
    deployment_type: deploymentType,
    note: input.note,
    binding_hash: bindingHash,
    backend: deps.backend.kind,
    protected_flow: validation.blast_radius.protected_flow,
    protected_tabs: validation.blast_radius.protected_tabs,
    preview,
    created_at: nowIso,
    updated_at: nowIso,
  };
  if (ticket.chit_request_id !== undefined) record.chit_request_id = ticket.chit_request_id;
  if (ticket.reason !== undefined) record.reason = ticket.reason;

  if (ticket.status === "denied" || ticket.status === "expired") {
    record.status = ticket.status;
    deps.stateStore.save(record);
    throw approvalDeniedError(record);
  }
  deps.stateStore.save(record);

  return {
    deploy_id: deployId,
    status: "pending",
    ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
    protected_flow: record.protected_flow,
    preview,
  };
}

export async function awaitDeploy(input: AwaitDeployInput, deps: DeployDeps): Promise<AwaitDeployResult> {
  const timeoutS = input.timeout_s ?? DEFAULT_AWAIT_TIMEOUT_S;
  if (!Number.isFinite(timeoutS) || timeoutS <= 0 || timeoutS > MAX_AWAIT_TIMEOUT_S) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "await_deploy timeout_s must be between 1 and 600", {
      timeout_s: timeoutS,
    });
  }
  if (!isValidDeployId(input.deploy_id)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `invalid deploy_id "${input.deploy_id}"`, {
      deploy_id: input.deploy_id,
    });
  }
  const initial = deps.stateStore.get(input.deploy_id);
  if (!initial) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `deploy ${input.deploy_id} not found`, {
      deploy_id: input.deploy_id,
    });
  }
  if (initial.owner !== input.ownerClient) {
    throw new McpError("ERR_TIER_FORBIDDEN", `deploy ${input.deploy_id} is owned by another client`, {
      deploy_id: input.deploy_id,
    });
  }
  const alreadySettled = settledResult(initial);
  if (alreadySettled) return alreadySettled;
  if (initial.backend !== deps.backend.kind) {
    throw new McpError(
      "ERR_APPROVAL_DENIED",
      `deploy ${initial.deploy_id} was created with ${initial.backend} approval backend; refusing to settle with ${deps.backend.kind} backend`,
      {
        deploy_id: initial.deploy_id,
        created_backend: initial.backend,
        current_backend: deps.backend.kind,
        reason: `deploy was created with ${initial.backend} approval backend`,
      },
    );
  }

  const now = deps.now ?? Date.now;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = deps.sleep ?? ((ms: number) => shutdown.sleep(ms).then(() => undefined));
  const deadline = now() + timeoutS * 1000;
  let record = initial;
  let ticket: ApprovalTicket = {
    status: "pending",
    ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
  };
  const changedTabs = record.preview.flows.filter((flow) => flow.changed).map((flow) => flow.label);
  const request: ApprovalRequest = {
    deploy_id: record.deploy_id,
    binding_hash: record.binding_hash,
    base_rev: record.base_rev,
    deployment_type: record.deployment_type,
    ...(record.note !== undefined ? { note: record.note } : {}),
    caller: record.owner,
    diff_summary: approvalDiffSummary(record.preview.totals, changedTabs),
    affected_tabs: changedTabs,
    protected: record.protected_flow,
  };

  for (;;) {
    const decision = await deps.backend.pollApproval(request, ticket);
    if (decision.chit_request_id !== undefined)
      ticket = { ...ticket, chit_request_id: decision.chit_request_id };
    record = deps.stateStore.get(input.deploy_id) ?? record;
    const settled = settledResult(record);
    if (settled) return settled;

    if (decision.status === "approved") {
      const executed = await deps.stateStore.runExecution(record.deploy_id, async () => {
        const current = deps.stateStore.get(input.deploy_id);
        if (!current || current.status !== "pending") return current ?? record;
        let next: DeployState;
        let propagate: McpError | undefined;
        try {
          // Freeze the draft so a concurrent patch cannot change what is validated, hashed and posted (#80).
          const draft = structuredClone(deps.draftStore.get(current.draft_id, current.owner));
          const live = await deps.client.getFlows();
          if (live.rev !== current.base_rev) {
            throw new McpError(
              "ERR_STALE_REV",
              `live rev ${live.rev} differs from deploy base_rev ${current.base_rev}; re-validate and draft_deploy again`,
              { deploy_id: current.deploy_id, base_rev: current.base_rev, live_rev: live.rev },
            );
          }
          const protectedIds = deps.protectedFlows?.() ?? protectedFlowsFromEnv();
          const validation = validateDraft(draft, {
            base_flows: stripCredentialValues(live.flows),
            protectedFlows: protectedIds,
            schemas: await deploySchemas(draft, deps),
          });
          if (!validation.ok) {
            const first = validation.errors[0];
            throw new McpError(
              first?.code ?? "ERR_SCHEMA_VALIDATION",
              `draft ${draft.draft_id} failed re-validation before execution: ${first?.message ?? "hard errors present"}`,
              { deploy_id: current.deploy_id, draft_id: draft.draft_id, errors: validation.errors },
            );
          }
          const previouslyProtected = new Set(current.protected_tabs);
          const newlyProtected = validation.blast_radius.protected_tabs.filter(
            (id) => !previouslyProtected.has(id),
          );
          if (validation.blast_radius.protected_flow && newlyProtected.length > 0) {
            const tabsLabel = newlyProtected.join(", ");
            throw new McpError(
              "ERR_PROTECTED_FLOW",
              deps.backend.kind === "chit"
                ? `deploy ${current.deploy_id} now touches protected flow(s) [${tabsLabel}] that were not protected at draft_deploy; submit a new draft_deploy whose note flags "protected" so Chit approval can be requested`
                : `deploy ${current.deploy_id} now touches protected flow(s) [${tabsLabel}]; approval is mandatory and the Chit backend is disabled (DEPLOY_APPROVAL=none)`,
              {
                deploy_id: current.deploy_id,
                protected_tabs: newlyProtected,
                backend: deps.backend.kind,
              },
            );
          }
          const currentHash = approvalBindingHash({
            diff: computeDraftDiff(live.flows, draft.flows, current.base_rev, { redact: false }),
            credential_digest: credentialChangeDigest(live.flows, draft.flows),
            base_rev: current.base_rev,
            deployment_type: current.deployment_type,
          });
          if (currentHash !== current.binding_hash) {
            throw new McpError(
              "ERR_APPROVAL_DENIED",
              `deploy ${current.deploy_id}: draft changed since approval; submit a new draft_deploy`,
              { deploy_id: current.deploy_id, draft_id: draft.draft_id },
            );
          }
          const executed = await deps.executor.execute({ deploy: current, draft });
          const at = new Date(now()).toISOString();
          next = {
            ...current,
            status: "executed",
            updated_at: at,
            executed_at: at,
            ...(executed?.snapshot_id !== undefined ? { snapshot_id: executed.snapshot_id } : {}),
            ...(executed?.rev_after !== undefined ? { rev_after: executed.rev_after } : {}),
            ...(executed?.health_watch !== undefined
              ? {
                  health_watch: executed.health_watch,
                  health_verified: executed.health_watch.skipped !== true,
                }
              : {}),
          };
        } catch (error) {
          const details = error instanceof McpError ? error.details : undefined;
          next = {
            ...current,
            status: "failed",
            updated_at: new Date(now()).toISOString(),
            error: failureMessage(error),
            ...(typeof details?.snapshot_id === "string" ? { snapshot_id: details.snapshot_id } : {}),
            ...(typeof details?.rev_after === "string" ? { rev_after: details.rev_after } : {}),
          };
          if (error instanceof McpError && error.code === "ERR_PROTECTED_FLOW") {
            deps.stateStore.save(next);
            throw error;
          }
          if (
            error instanceof McpError &&
            (error.code === "ERR_POST_DEPLOY_ERRORS" ||
              (error.code === "ERR_APPROVAL_DENIED" && error.details?.rollback !== undefined))
          ) {
            propagate = error;
          }
        }
        deps.stateStore.save(next);
        if (propagate !== undefined) throw propagate;
        return next;
      });
      return settledResult(executed) ?? pendingResult(executed);
    }

    if (decision.status === "denied" || decision.status === "expired") {
      const next: DeployState = {
        ...record,
        status: decision.status,
        updated_at: new Date(now()).toISOString(),
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      };
      deps.stateStore.save(next);
      throw approvalDeniedError(next);
    }

    if (now() >= deadline) return pendingResult(record);
    const waitMs = Math.min(pollIntervalMs, Math.max(1, deadline - now()));
    await sleep(waitMs);
    if (shutdown.shuttingDown) return pendingResult(record);
  }
}
