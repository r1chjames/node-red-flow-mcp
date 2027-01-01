import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { dataDirFromEnv } from "./config/paths.js";

export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_AUDIT_MAX_FILES = 5;

export function hashArgs(args: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(args ?? {}), "utf8")
    .digest("hex");
}

export interface AuditFields {
  caller: string;
  tier: string;
  tool: string;
  args: unknown;
  argsHash?: string;
  outcome: string;
}

export interface AuditRecord {
  ts: string;
  caller: string;
  tier: string;
  tool: string;
  args_sha256: string;
  outcome: string;
}

function auditFileSize(path: string): number {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`refusing to write audit log through symlink "${path}"`);
  }
  if (!stats.isFile()) {
    throw new Error(`audit log path "${path}" is not a regular file`);
  }
  return stats.size;
}

export class AuditLog {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;

  constructor(path: string, maxBytes = DEFAULT_AUDIT_MAX_BYTES, maxFiles = DEFAULT_AUDIT_MAX_FILES) {
    this.path = path;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): AuditLog {
    const configured = Number(env.AUDIT_LOG_MAX_BYTES);
    const maxBytes = Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_AUDIT_MAX_BYTES;
    return new AuditLog(env.AUDIT_LOG_PATH?.trim() || join(dataDirFromEnv(env), "audit.jsonl"), maxBytes);
  }

  private rotate(): void {
    // shortcut: cross-process rotation is not atomic; add file locking if several processes share one audit log.
    const oldest = `${this.path}.${this.maxFiles}`;
    if (existsSync(oldest)) unlinkSync(oldest);
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const from = `${this.path}.${index}`;
      if (existsSync(from)) renameSync(from, `${this.path}.${index + 1}`);
    }
    renameSync(this.path, `${this.path}.1`);
  }

  record(fields: AuditFields): AuditRecord {
    // Only the hash of the args is persisted, never the args themselves (tokens live there).
    const record: AuditRecord = {
      ts: new Date().toISOString(),
      caller: fields.caller,
      tier: fields.tier,
      tool: fields.tool,
      args_sha256: fields.argsHash ?? hashArgs(fields.args),
      outcome: fields.outcome,
    };
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);

    // Only set the directory mode when we create it: an existing parent may be shared
    // (e.g. /tmp) or not ours to chmod, and an EPERM there would silence every audit write.
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const size = auditFileSize(this.path);
    if (size > 0 && size + bytes > this.maxBytes) {
      this.rotate();
    }

    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(this.path, flags, 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, line);
    } finally {
      closeSync(fd);
    }

    return record;
  }
}
