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
import { join } from "node:path";
import {
  deployStateDirFromEnv,
  type ApprovalBackend,
  type ApprovalBackendKind,
  type ApprovalRequest,
  type ApprovalState,
  type ApprovalTicket,
} from "./state.js";

/** A pending rollback/admin approval, persisted like a deploy so a later slot can settle it. */
export interface PendingApprovalRecord {
  request_id: string;
  owner: string;
  tool: string;
  /** Approval backend that created the request; a pending record never settles under another. */
  backend: ApprovalBackendKind;
  args: Record<string, unknown>;
  request: ApprovalRequest;
  chit_request_id?: string;
  /** Rollback: tabs protected at planning time, so a growing allowlist still fails closed. */
  protected_tabs?: string[];
  /** remove_module: node types owned by the module at planning time. */
  types?: string[];
  created_at: string;
  updated_at: string;
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
let tmpCounter = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

function isValidRequest(value: unknown): value is ApprovalRequest {
  if (!isRecord(value)) return false;
  if (typeof value.deploy_id !== "string" || value.deploy_id === "") return false;
  if (typeof value.binding_hash !== "string" || value.binding_hash === "") return false;
  if (typeof value.base_rev !== "string" || typeof value.deployment_type !== "string") return false;
  if (
    !isOptionalString(value.note) ||
    !isOptionalString(value.caller) ||
    !isOptionalString(value.diff_summary)
  ) {
    return false;
  }
  if (!isStringArray(value.affected_tabs)) return false;
  if (value.protected !== undefined && typeof value.protected !== "boolean") return false;
  return true;
}

function isValidRecord(value: unknown, expectedId: string): value is PendingApprovalRecord {
  if (!isRecord(value)) return false;
  if (value.request_id !== expectedId) return false;
  if (typeof value.owner !== "string" || value.owner === "") return false;
  if (typeof value.tool !== "string" || value.tool === "") return false;
  if (value.backend !== "none" && value.backend !== "chit") return false;
  if (!isRecord(value.args)) return false;
  if (!isValidRequest(value.request)) return false;
  if (!isOptionalString(value.chit_request_id)) return false;
  if (!isStringArray(value.protected_tabs) || !isStringArray(value.types)) return false;
  if (
    typeof value.created_at !== "string" ||
    !Number.isFinite(Date.parse(value.created_at)) ||
    typeof value.updated_at !== "string" ||
    !Number.isFinite(Date.parse(value.updated_at))
  ) {
    return false;
  }
  return true;
}

/** Persists pending rollback/admin approval requests with the deploy store's file hardening. */
export class PendingApprovalStore {
  private readonly dir: string;
  private readonly records = new Map<string, PendingApprovalRecord>();

  constructor(options: { dir?: string } = {}) {
    this.dir = options.dir ?? join(deployStateDirFromEnv(), "approvals");
    this.ensureDir();
    this.loadExisting();
  }

  private filePath(requestId: string): string {
    return join(this.dir, `${requestId}.json`);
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
      throw new Error(`approval state dir "${this.dir}" is not a regular directory`);
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`approval state dir "${this.dir}" is not owned by uid ${uid}`);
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
      const requestId = name.slice(0, -".json".length);
      if (!REQUEST_ID_RE.test(requestId)) continue;
      const path = join(this.dir, name);
      try {
        const stats = lstatSync(path);
        if (!stats.isFile() || stats.isSymbolicLink()) {
          unlinkSync(path);
          continue;
        }
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!isValidRecord(parsed, requestId)) {
          this.removeFile(requestId);
          continue;
        }
        this.records.set(requestId, parsed);
      } catch {
        this.removeFile(requestId);
      }
    }
  }

  private removeFile(requestId: string): void {
    try {
      unlinkSync(this.filePath(requestId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // best-effort removal; the record is absent from memory either way
      }
    }
  }

  private writeFile(record: PendingApprovalRecord): void {
    if (!REQUEST_ID_RE.test(record.request_id)) {
      throw new Error(`invalid approval request_id "${record.request_id}"`);
    }
    this.ensureDir();
    const finalPath = this.filePath(record.request_id);
    try {
      const existing = lstatSync(finalPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`refusing to write approval state through non-regular file "${finalPath}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tmpPath = join(this.dir, `.${record.request_id}.${process.pid}.${Date.now()}.${tmpCounter++}.tmp`);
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

  get(requestId: string): PendingApprovalRecord | undefined {
    const record = this.records.get(requestId);
    return record === undefined ? undefined : structuredClone(record);
  }

  save(record: PendingApprovalRecord): void {
    this.writeFile(record);
    this.records.set(record.request_id, structuredClone(record));
  }

  delete(requestId: string): void {
    this.removeFile(requestId);
    this.records.delete(requestId);
  }
}

const settling = new Set<string>();

/** Claims a pending request for settlement in this process; false if another call is already settling it. */
export function claimApprovalSettlement(requestId: string): boolean {
  if (settling.has(requestId)) return false;
  settling.add(requestId);
  return true;
}

export function releaseApprovalSettlement(requestId: string): void {
  settling.delete(requestId);
}

let sharedStore: PendingApprovalStore | undefined;

export function sharedPendingApprovalStore(): PendingApprovalStore {
  sharedStore ??= new PendingApprovalStore();
  return sharedStore;
}

export function ticketFromRecord(record: PendingApprovalRecord): ApprovalTicket {
  return {
    status: "pending",
    ...(record.chit_request_id !== undefined ? { chit_request_id: record.chit_request_id } : {}),
  };
}

export interface ApprovalWaitOptions {
  backend: ApprovalBackend;
  request: ApprovalRequest;
  ticket: ApprovalTicket;
  timeoutMs: number;
  pollIntervalMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ApprovalWaitOutcome {
  status: ApprovalState;
  ticket: ApprovalTicket;
}

/** Polls a pending approval until it settles or the timeout expires, returning pending at the boundary. */
export async function waitForApprovalDecision(options: ApprovalWaitOptions): Promise<ApprovalWaitOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + options.timeoutMs;
  let ticket = options.ticket;
  if (ticket.status === "approved" || ticket.status === "denied" || ticket.status === "expired") {
    return { status: ticket.status, ticket };
  }
  for (;;) {
    const decision = await options.backend.pollApproval(options.request, ticket);
    if (decision.chit_request_id !== undefined) {
      ticket = { ...ticket, chit_request_id: decision.chit_request_id };
    }
    if (decision.status === "approved" || decision.status === "denied" || decision.status === "expired") {
      return { status: decision.status, ticket: decision };
    }
    const current = now();
    if (current >= deadline) return { status: "pending", ticket };
    await sleep(Math.max(1, Math.min(options.pollIntervalMs, deadline - current)));
  }
}
