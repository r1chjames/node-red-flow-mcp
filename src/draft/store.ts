// Error mapping for draft store lookups:
// - missing or expired draft => ERR_DRAFT_EXPIRED (per SPEC).
// - cross-client ownership => ERR_TIER_FORBIDDEN: the 14 SPEC codes have no ownership code and this is
//   the nearest existing refusal that does not leak draft contents.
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
import { join } from "node:path";
import { dataDirFromEnv } from "../config/paths.js";
import { McpError } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import { isTier } from "../tiers.js";
import { draftMetadata } from "./types.js";
import type { Draft, DraftMetadata, DraftOpRecord, DraftOwner } from "./types.js";

export const DEFAULT_DRAFT_TTL_MS = 60 * 60_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** Largest timestamp a JS Date can represent (ms), also the TTL upper bound. */
export const MAX_DRAFT_TTL_MS = 8_640_000_000_000_000;

const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
let tmpCounter = 0;

export function draftDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.NODERED_DRAFT_DIR?.trim();
  return configured || join(dataDirFromEnv(env), "drafts");
}

// Validates after multiplication so an env like 1e308 falls back instead of overflowing to Infinity.
function validTtlMs(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0 || value >= MAX_DRAFT_TTL_MS) return undefined;
  return value;
}

export function ttlMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.NODERED_DRAFT_TTL_MIN);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_DRAFT_TTL_MS;
  return validTtlMs(minutes * 60_000) ?? DEFAULT_DRAFT_TTL_MS;
}

function isValidDraftId(draftId: string): boolean {
  return DRAFT_ID_RE.test(draftId);
}

export interface DraftStoreOptions {
  dir?: string;
  ttlMs?: number;
  now?: () => number;
  sweepIntervalMs?: number;
  persist?: boolean;
}

export interface DraftBeginInput {
  owner: DraftOwner;
  base_rev: string;
  flows: NodeRedNode[];
  flow_ids?: string[];
  description?: string;
  draft_id?: string;
  ttlMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDateString(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isDraftOpRecord(value: unknown): value is DraftOpRecord {
  if (!isRecord(value)) return false;
  if (typeof value.seq !== "number" || !Number.isFinite(value.seq)) return false;
  if (typeof value.tool !== "string") return false;
  if (typeof value.at !== "string") return false;
  if (!Array.isArray(value.touched) || !value.touched.every((item) => typeof item === "string")) {
    return false;
  }
  if (value.summary !== undefined && typeof value.summary !== "string") return false;
  if (value.ops !== undefined) {
    if (!Array.isArray(value.ops)) return false;
    if (!value.ops.every((op) => isRecord(op) && typeof op.op === "string")) return false;
  }
  return true;
}

/** Deep-removes every `credentials` property before a draft is written to disk. */
function stripCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripCredentials(item));
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "credentials") continue;
      copy[key] = stripCredentials(entry);
    }
    return copy;
  }
  return value;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidDraft(value: unknown, expectedId: string): value is Draft {
  if (!isRecord(value)) return false;
  if (value.draft_id !== expectedId) return false;
  if (!isRecord(value.owner)) return false;
  if (typeof value.owner.client !== "string") return false;
  if (!isTier(value.owner.tier)) return false;
  if (typeof value.base_rev !== "string") return false;
  if (!isValidDateString(value.created_at)) return false;
  if (!isValidDateString(value.expires_at)) return false;
  if (value.description !== undefined && typeof value.description !== "string") return false;
  if (
    value.flow_ids !== undefined &&
    (!Array.isArray(value.flow_ids) || !value.flow_ids.every((item) => typeof item === "string"))
  ) {
    return false;
  }
  if (value.scope_flow_ids !== undefined && !isStringArray(value.scope_flow_ids)) return false;
  if (!Array.isArray(value.flows)) return false;
  if (typeof value.seq !== "number" || !Number.isFinite(value.seq)) return false;
  if (!Array.isArray(value.ops) || !value.ops.every(isDraftOpRecord)) return false;
  if (!isRecord(value.refs)) return false;
  if (!Object.values(value.refs).every((item) => typeof item === "string")) return false;
  return true;
}

export class DraftStore {
  private readonly dir: string;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly persistEnabled: boolean;
  private readonly drafts = new Map<string, Draft>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: DraftStoreOptions = {}) {
    this.dir = options.dir ?? draftDirFromEnv();
    this.defaultTtlMs = validTtlMs(options.ttlMs ?? ttlMsFromEnv()) ?? DEFAULT_DRAFT_TTL_MS;
    this.now = options.now ?? Date.now;
    this.persistEnabled = options.persist ?? true;

    if (this.persistEnabled) {
      this.ensureDir();
      this.loadExisting();
    }

    const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (sweepIntervalMs > 0) {
      this.timer = setInterval(() => this.sweep(), sweepIntervalMs);
      this.timer.unref();
    }
  }

  private filePath(draftId: string): string {
    return join(this.dir, `${draftId}.json`);
  }

  /** Refuses symlinked/non-directory/wrong-owner draft dirs; creates a fresh 0700 dir when absent. */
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
      throw new Error(`draft dir "${this.dir}" is not a regular directory`);
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`draft dir "${this.dir}" is not owned by uid ${uid}`);
    }
    if ((stats.mode & 0o777) !== 0o700) chmodSync(this.dir, 0o700);
  }

  private fileExists(draftId: string): boolean {
    try {
      lstatSync(this.filePath(draftId));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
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
      const draftId = name.slice(0, -".json".length);
      if (!isValidDraftId(draftId)) continue;
      const path = join(this.dir, name);
      try {
        const stats = lstatSync(path);
        if (!stats.isFile() || stats.isSymbolicLink()) {
          unlinkSync(path);
          continue;
        }
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!isValidDraft(parsed, draftId) || this.now() >= Date.parse(parsed.expires_at)) {
          this.removeFile(draftId);
          continue;
        }
        const sanitized = stripCredentials(parsed) as Draft;
        if (JSON.stringify(sanitized) !== JSON.stringify(parsed)) {
          // Best-effort clean rewrite; a failed rewrite must never delete the valid legacy file.
          try {
            this.writeFile(sanitized);
          } catch {
            // Keep the original file; the next save will rewrite sanitized.
          }
        }
        this.drafts.set(draftId, sanitized);
      } catch {
        this.removeFile(draftId);
      }
    }
  }

  private writeFile(draft: Draft): void {
    if (!isValidDraftId(draft.draft_id)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `invalid draft_id "${draft.draft_id}"`, {
        draft_id: draft.draft_id,
      });
    }
    this.ensureDir();
    const finalPath = this.filePath(draft.draft_id);
    try {
      const existing = lstatSync(finalPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`refusing to write draft through non-regular file "${finalPath}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tmpPath = join(this.dir, `.${draft.draft_id}.${process.pid}.${Date.now()}.${tmpCounter++}.tmp`);
    try {
      const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(tmpPath, flags, 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeSync(fd, JSON.stringify(stripCredentials(draft), null, 2));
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

  private removeFile(draftId: string): void {
    if (!this.persistEnabled) return;
    try {
      unlinkSync(this.filePath(draftId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // best-effort removal; the draft is gone from memory either way
      }
    }
  }

  private persist(draft: Draft): void {
    if (!this.persistEnabled) return;
    this.writeFile(draft);
  }

  begin(input: DraftBeginInput): Draft {
    const draftId = input.draft_id ?? randomUUID();
    if (!isValidDraftId(draftId)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `invalid draft_id "${draftId}"`, { draft_id: draftId });
    }
    if (this.drafts.has(draftId) || (this.persistEnabled && this.fileExists(draftId))) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `draft ${draftId} already exists; refusing to overwrite`, {
        draft_id: draftId,
      });
    }
    const createdAt = new Date(this.now());
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    const expiresMs = createdAt.getTime() + ttlMs;
    if (
      !Number.isFinite(ttlMs) ||
      ttlMs <= 0 ||
      !Number.isFinite(createdAt.getTime()) ||
      !Number.isFinite(expiresMs) ||
      expiresMs > MAX_DRAFT_TTL_MS
    ) {
      throw new McpError("ERR_SCHEMA_VALIDATION", "draft TTL is invalid or out of range", {
        ttl_ms: ttlMs,
      });
    }
    const draft: Draft = {
      draft_id: draftId,
      owner: { client: input.owner.client, tier: input.owner.tier },
      base_rev: input.base_rev,
      created_at: createdAt.toISOString(),
      expires_at: new Date(expiresMs).toISOString(),
      flows: structuredClone(input.flows),
      seq: 0,
      ops: [],
      refs: {},
    };
    if (input.description !== undefined) draft.description = input.description;
    if (input.flow_ids !== undefined) {
      draft.flow_ids = [...input.flow_ids];
      draft.scope_flow_ids = [...input.flow_ids];
    }

    this.drafts.set(draft.draft_id, draft);
    try {
      this.persist(draft);
    } catch (err) {
      this.drafts.delete(draft.draft_id);
      throw err;
    }
    return draft;
  }

  get(draft_id: string, ownerClient: string): Draft {
    if (!isValidDraftId(draft_id)) {
      throw new McpError(
        "ERR_DRAFT_EXPIRED",
        `draft ${draft_id} is missing or expired; call draft_begin to start a new draft`,
        { draft_id },
      );
    }
    const draft = this.drafts.get(draft_id);
    if (!draft) {
      throw new McpError(
        "ERR_DRAFT_EXPIRED",
        `draft ${draft_id} is missing or expired; call draft_begin to start a new draft`,
        { draft_id },
      );
    }
    if (this.now() >= Date.parse(draft.expires_at)) {
      this.drafts.delete(draft_id);
      this.removeFile(draft_id);
      throw new McpError(
        "ERR_DRAFT_EXPIRED",
        `draft ${draft_id} is expired; call draft_begin to start a new draft`,
        { draft_id, expires_at: draft.expires_at },
      );
    }
    if (draft.owner.client !== ownerClient) {
      throw new McpError("ERR_TIER_FORBIDDEN", `draft ${draft_id} is owned by another client`, {
        draft_id,
      });
    }
    return draft;
  }

  save(draft: Draft): void {
    if (!isValidDraftId(draft.draft_id)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `invalid draft_id "${draft.draft_id}"`, {
        draft_id: draft.draft_id,
      });
    }
    this.persist(draft);
  }

  discard(draft_id: string, ownerClient: string): boolean {
    if (!isValidDraftId(draft_id)) return false;
    const draft = this.drafts.get(draft_id);
    if (!draft) return false;
    if (this.now() >= Date.parse(draft.expires_at)) {
      this.drafts.delete(draft_id);
      this.removeFile(draft_id);
      return false;
    }
    if (draft.owner.client !== ownerClient) {
      throw new McpError("ERR_TIER_FORBIDDEN", `draft ${draft_id} is owned by another client`, {
        draft_id,
      });
    }
    this.drafts.delete(draft_id);
    this.removeFile(draft_id);
    return true;
  }

  list(ownerClient?: string): DraftMetadata[] {
    this.sweep();
    const result: DraftMetadata[] = [];
    for (const draft of this.drafts.values()) {
      if (ownerClient !== undefined && draft.owner.client !== ownerClient) continue;
      result.push(draftMetadata(draft));
    }
    result.sort((a, b) =>
      a.created_at < b.created_at
        ? -1
        : a.created_at > b.created_at
          ? 1
          : a.draft_id < b.draft_id
            ? -1
            : a.draft_id > b.draft_id
              ? 1
              : 0,
    );
    return result;
  }

  sweep(): number {
    const now = this.now();
    let removed = 0;
    for (const [draftId, draft] of this.drafts) {
      if (now >= Date.parse(draft.expires_at)) {
        this.drafts.delete(draftId);
        this.removeFile(draftId);
        removed += 1;
      }
    }
    return removed;
  }

  close(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

let sharedStore: DraftStore | undefined;

export function getSharedDraftStore(): DraftStore {
  if (!sharedStore) sharedStore = new DraftStore();
  return sharedStore;
}

export function setSharedDraftStore(store: DraftStore | undefined): void {
  if (sharedStore && sharedStore !== store) sharedStore.close();
  sharedStore = store;
}

export function stopSharedDraftStore(): void {
  if (sharedStore) sharedStore.close();
  sharedStore = undefined;
}
