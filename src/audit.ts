import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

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

export class AuditLog {
  private readonly path: string;
  private readonly maxBytes: number;

  constructor(path: string, maxBytes = DEFAULT_AUDIT_MAX_BYTES) {
    this.path = path;
    this.maxBytes = maxBytes;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): AuditLog {
    const configured = Number(env.AUDIT_LOG_MAX_BYTES);
    const maxBytes = Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_AUDIT_MAX_BYTES;
    return new AuditLog(env.AUDIT_LOG_PATH ?? "audit.jsonl", maxBytes);
  }

  record(fields: AuditFields): AuditRecord {
    // Only the hash of the args is persisted, never the args themselves (tokens live there).
    const record: AuditRecord = {
      ts: new Date().toISOString(),
      caller: fields.caller,
      tier: fields.tier,
      tool: fields.tool,
      args_sha256: hashArgs(fields.args),
      outcome: fields.outcome,
    };
    const line = `${JSON.stringify(record)}\n`;

    mkdirSync(dirname(this.path), { recursive: true });
    if (existsSync(this.path)) {
      const size = statSync(this.path).size;
      if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) {
        renameSync(this.path, `${this.path}.1`);
      }
    }
    appendFileSync(this.path, line, "utf8");

    return record;
  }
}
