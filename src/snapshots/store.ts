import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { dataDirFromEnv } from "../config/paths.js";
import { McpError } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import type { Tier } from "../tiers.js";

export interface SnapshotMetadata {
  id: string;
  committed_at: string;
  caller: string;
  tier: Tier;
  note: string;
  diff_summary: string;
  chit_request_id?: string;
  deployment_type: string;
  rev_before: string;
  rev_after?: string;
  snapshot_kind?: "deploy" | "rollback";
}

export type SnapshotCommitMetadata = Omit<SnapshotMetadata, "id" | "committed_at">;

export interface SnapshotCommitInput {
  flows: NodeRedNode[];
  metadata: SnapshotCommitMetadata;
}

export interface SnapshotStoreOptions {
  repoPath?: string;
  staleLockMs?: number;
  lockTimeoutMs?: number;
  now?: () => number;
}

const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const LOCK_FILE = ".snapshot.lock";
const METADATA_DIR = "metadata";
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

const GIT_MAX_BUFFER = 50 * 1024 * 1024;

function invalidConfig(message: string, details?: Record<string, unknown>): McpError {
  return new McpError("ERR_SCHEMA_VALIDATION", message, details);
}

function sleepSync(ms: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

function git(repoPath: string, args: string[], encoding: "utf8" | "buffer" = "utf8"): string | Buffer {
  return execFileSync("git", args, {
    cwd: repoPath,
    encoding: encoding === "buffer" ? undefined : "utf8",
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }) as string | Buffer;
}

function compactTimestamp(iso: string): string {
  return iso.replace(/[-:.]/g, "");
}

export function snapshotRepoPathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.SNAPSHOT_REPO_PATH?.trim() || join(dataDirFromEnv(env), "snapshots");
}

export class SnapshotStore {
  readonly repoPath: string;
  private readonly staleLockMs: number;
  private readonly lockTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: SnapshotStoreOptions = {}) {
    this.repoPath = options.repoPath ?? snapshotRepoPathFromEnv();
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.validateRepo();
  }

  /** Creates the repository on first use; anything else already at the path is left alone. */
  private validateRepo(): void {
    const { repoPath } = this;
    try {
      mkdirSync(repoPath, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw invalidConfig(`cannot create snapshot repo "${repoPath}": ${(err as Error).message}`, {
        repoPath,
      });
    }
    const stats = lstatSync(repoPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw invalidConfig(`snapshot repo "${repoPath}" is not a regular directory`, { repoPath });
    }
    // A fresh ext4 volume holds only lost+found.
    const empty = readdirSync(repoPath).every((name) => name === "lost+found");
    try {
      if (empty) git(repoPath, ["init", "-q"]);
      // --show-toplevel rather than --git-dir: a directory inside some other repository must
      // not have snapshots committed to that repository.
      const top = String(git(repoPath, ["rev-parse", "--show-toplevel"])).trim();
      if (realpathSync(top) === realpathSync(repoPath)) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw invalidConfig("git is not installed; it is needed to store flow snapshots", { repoPath });
      }
      const detail = String((err as { stderr?: unknown }).stderr ?? "").trim();
      throw invalidConfig(
        `snapshot repo "${repoPath}" is not a usable git repository${detail ? `: ${detail.slice(0, 300)}` : ""}`,
        { repoPath },
      );
    }
    throw invalidConfig(`snapshot repo "${repoPath}" is not the root of a git repository`, { repoPath });
  }

  private metadataPath(id: string): string {
    return join(this.repoPath, METADATA_DIR, `${id}.json`);
  }

  private flowsPath(): string {
    return join(this.repoPath, "flows.json");
  }

  private acquireLock(): string {
    const lockPath = join(this.repoPath, LOCK_FILE);
    const deadline = Date.now() + this.lockTimeoutMs;
    const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
    for (;;) {
      try {
        const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
        const fd = openSync(lockPath, flags, 0o600);
        try {
          writeSync(fd, token);
        } finally {
          closeSync(fd);
        }
        return token;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      if (this.breakStaleLock()) continue;
      if (Date.now() >= deadline) {
        throw invalidConfig(`snapshot store lock "${lockPath}" is held by another writer`, {
          repoPath: this.repoPath,
        });
      }
      sleepSync(10);
    }
  }

  private breakStaleLock(): boolean {
    const lockPath = join(this.repoPath, LOCK_FILE);
    try {
      const stats = lstatSync(lockPath);
      if (Date.now() - stats.mtimeMs <= this.staleLockMs) return false;
      const content = readFileSync(lockPath, "utf8");
      const recheck = lstatSync(lockPath);
      if (Date.now() - recheck.mtimeMs <= this.staleLockMs) return false;
      if (readFileSync(lockPath, "utf8") !== content) return false;
      unlinkSync(lockPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw err;
    }
  }

  private releaseLock(token: string): void {
    const lockPath = join(this.repoPath, LOCK_FILE);
    try {
      if (readFileSync(lockPath, "utf8") !== token) return;
      unlinkSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }

  private rollbackCommit(relFlows: string, relMetadata: string, id: string): void {
    try {
      git(this.repoPath, ["reset", "-q", "--", relFlows, relMetadata]);
    } catch {
      // No HEAD yet or a held index lock; best-effort unstage.
    }
    let hasHead = false;
    try {
      git(this.repoPath, ["rev-parse", "--verify", "HEAD"]);
      hasHead = true;
    } catch {
      // No HEAD yet.
    }
    if (hasHead) {
      try {
        const headFlows = String(git(this.repoPath, ["show", "HEAD:flows.json"]));
        const tmp = `${this.flowsPath()}.rollback-${process.pid}-${Date.now()}`;
        try {
          writeFileSync(tmp, headFlows, { mode: 0o600 });
          renameSync(tmp, this.flowsPath());
        } catch {
          try {
            unlinkSync(tmp);
          } catch {
            // best-effort cleanup
          }
        }
      } catch {
        try {
          unlinkSync(this.flowsPath());
        } catch {
          // HEAD has no flows.json or it is already gone.
        }
      }
    } else {
      try {
        git(this.repoPath, ["rm", "--cached", "-q", "--ignore-unmatch", "--", relFlows, relMetadata]);
      } catch {
        // Best-effort index cleanup (e.g. held index lock).
      }
      try {
        unlinkSync(this.flowsPath());
      } catch {
        // Already absent.
      }
    }
    try {
      unlinkSync(this.metadataPath(id));
    } catch {
      // Already absent.
    }
  }

  private nextSnapshotId(timestamp: string): string {
    const compact = compactTimestamp(timestamp);
    const prefix = `snap-${compact}-`;
    let seq = 1;
    for (;;) {
      const candidate = `${prefix}${String(seq).padStart(4, "0")}`;
      try {
        lstatSync(this.metadataPath(candidate));
        seq += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return candidate;
        throw err;
      }
    }
  }

  commitSnapshot(input: SnapshotCommitInput): SnapshotMetadata {
    const committedAt = new Date(this.now()).toISOString();
    const token = this.acquireLock();
    try {
      mkdirSync(join(this.repoPath, METADATA_DIR), { recursive: true });
      const id = this.nextSnapshotId(committedAt);
      const metadata: SnapshotMetadata = {
        id,
        committed_at: committedAt,
        caller: input.metadata.caller,
        tier: input.metadata.tier,
        note: input.metadata.note,
        diff_summary: input.metadata.diff_summary,
        ...(input.metadata.chit_request_id !== undefined
          ? { chit_request_id: input.metadata.chit_request_id }
          : {}),
        deployment_type: input.metadata.deployment_type,
        rev_before: input.metadata.rev_before,
        ...(input.metadata.rev_after !== undefined ? { rev_after: input.metadata.rev_after } : {}),
        ...(input.metadata.snapshot_kind !== undefined
          ? { snapshot_kind: input.metadata.snapshot_kind }
          : {}),
      };
      const relFlows = "flows.json";
      const relMetadata = `${METADATA_DIR}/${id}.json`;
      const tmpSuffix = `.tmp-${process.pid}-${Date.now()}`;
      const flowsTmp = `${this.flowsPath()}${tmpSuffix}`;
      const metaTmp = `${this.metadataPath(id)}${tmpSuffix}`;
      try {
        writeFileSync(flowsTmp, JSON.stringify(input.flows, null, 2), { mode: 0o600 });
        renameSync(flowsTmp, this.flowsPath());
        writeFileSync(metaTmp, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
        renameSync(metaTmp, this.metadataPath(id));
        git(this.repoPath, ["add", "--", relFlows, relMetadata]);
        git(this.repoPath, [
          "-c",
          "user.name=node-red-flow-mcp",
          "-c",
          "user.email=node-red-flow-mcp@localhost",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--no-verify",
          "-m",
          `snapshot: ${id}`,
        ]);
        return metadata;
      } catch (err) {
        for (const tmp of [flowsTmp, metaTmp]) {
          try {
            unlinkSync(tmp);
          } catch {
            // best-effort cleanup
          }
        }
        this.rollbackCommit(relFlows, relMetadata, id);
        throw err;
      }
    } finally {
      this.releaseLock(token);
    }
  }

  recordRevAfter(id: string, revAfter: string): SnapshotMetadata {
    if (!SNAPSHOT_ID_RE.test(id)) {
      throw invalidConfig(`unknown snapshot id "${id}"`, { snapshot_id: id });
    }
    const token = this.acquireLock();
    try {
      const current = this.readSnapshot(id).metadata;
      if (current.rev_after === revAfter) return current;
      const updated: SnapshotMetadata = { ...current, rev_after: revAfter };
      const tmp = `${this.metadataPath(id)}.tmp-${process.pid}-${Date.now()}`;
      try {
        mkdirSync(join(this.repoPath, METADATA_DIR), { recursive: true });
        writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
        renameSync(tmp, this.metadataPath(id));
        git(this.repoPath, ["add", "--", `${METADATA_DIR}/${id}.json`]);
        git(this.repoPath, [
          "-c",
          "user.name=node-red-flow-mcp",
          "-c",
          "user.email=node-red-flow-mcp@localhost",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--no-verify",
          "-m",
          `snapshot: ${id} rev_after`,
        ]);
        return updated;
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          // best-effort cleanup
        }
        try {
          writeFileSync(this.metadataPath(id), `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
        } catch {
          // best-effort rollback
        }
        throw err;
      }
    } finally {
      this.releaseLock(token);
    }
  }

  private parseMetadata(id: string, raw: string): SnapshotMetadata {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw invalidConfig(`snapshot metadata "${id}" is not valid JSON`, { snapshot_id: id });
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidConfig(`snapshot metadata "${id}" is malformed`, { snapshot_id: id });
    }
    const record = parsed as Record<string, unknown>;
    if (
      record.id !== id ||
      typeof record.committed_at !== "string" ||
      typeof record.caller !== "string" ||
      typeof record.tier !== "string" ||
      typeof record.note !== "string" ||
      typeof record.diff_summary !== "string" ||
      typeof record.deployment_type !== "string" ||
      typeof record.rev_before !== "string"
    ) {
      throw invalidConfig(`snapshot metadata "${id}" is malformed`, { snapshot_id: id });
    }
    return parsed as SnapshotMetadata;
  }

  listSnapshots(limit = 20): SnapshotMetadata[] {
    let names: string[];
    try {
      names = readdirSync(join(this.repoPath, METADATA_DIR));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const snapshots: SnapshotMetadata[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (!SNAPSHOT_ID_RE.test(id)) continue;
      const raw = readFileSync(this.metadataPath(id), "utf8");
      snapshots.push(this.parseMetadata(id, raw));
    }
    snapshots.sort((a, b) => {
      if (a.committed_at !== b.committed_at) return a.committed_at < b.committed_at ? 1 : -1;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
    const capped = Math.max(0, Math.min(limit, snapshots.length));
    return snapshots.slice(0, capped);
  }

  readSnapshot(id: string): { metadata: SnapshotMetadata; flows: NodeRedNode[]; raw: string } {
    if (!SNAPSHOT_ID_RE.test(id)) {
      throw invalidConfig(`unknown snapshot id "${id}"`, { snapshot_id: id });
    }
    let commitLog: string;
    try {
      commitLog = String(
        git(this.repoPath, ["log", "--format=%H", "--", `${METADATA_DIR}/${id}.json`]),
      ).trim();
    } catch {
      throw invalidConfig(`unknown snapshot id "${id}"`, { snapshot_id: id });
    }
    const commit = commitLog.split("\n")[0]?.trim();
    if (!commit) {
      throw invalidConfig(`unknown snapshot id "${id}"`, { snapshot_id: id });
    }
    let rawMeta: string;
    try {
      rawMeta = String(git(this.repoPath, ["show", `${commit}:${METADATA_DIR}/${id}.json`]));
    } catch {
      throw invalidConfig(`unknown snapshot id "${id}"`, { snapshot_id: id });
    }
    const metadata = this.parseMetadata(id, rawMeta);
    const raw = String(git(this.repoPath, ["show", `${commit}:flows.json`]));
    let flows: unknown;
    try {
      flows = JSON.parse(raw);
    } catch {
      throw invalidConfig(`snapshot "${id}" flows.json is not valid JSON`, { snapshot_id: id });
    }
    if (!Array.isArray(flows)) {
      throw invalidConfig(`snapshot "${id}" flows.json is not an array`, { snapshot_id: id });
    }
    return { metadata, flows: flows as NodeRedNode[], raw };
  }
}
