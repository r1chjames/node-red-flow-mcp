import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog, hashArgs } from "../src/audit.js";

function readAllFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map((entry) => join(dir, entry.toString()))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"));
}

describe("AuditLog", () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("record appends one JSON line per call with hashed args", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const path = join(dir, "audit.jsonl");
    const log = new AuditLog(path);

    const firstArgs = { flowId: "abc", action: "read" };
    const secondArgs = { flowId: "xyz", action: "write" };
    log.record({ caller: "mcp", tier: "read-only", tool: "get_flow", args: firstArgs, outcome: "ok" });
    log.record({ caller: "mcp", tier: "write", tool: "deploy", args: secondArgs, outcome: "denied" });

    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);

    const records: unknown[] = lines.map((line) => JSON.parse(line));
    const first = records[0] as Record<string, unknown>;
    const second = records[1] as Record<string, unknown>;

    expect(typeof first.ts).toBe("string");
    expect(Number.isNaN(Date.parse(first.ts as string))).toBe(false);
    expect(first.caller).toBe("mcp");
    expect(first.tier).toBe("read-only");
    expect(first.tool).toBe("get_flow");
    expect(first.args_sha256).toBe(hashArgs(firstArgs));
    expect(first.args_sha256).toBe(createHash("sha256").update(JSON.stringify(firstArgs)).digest("hex"));
    expect(first.outcome).toBe("ok");

    expect(second.tool).toBe("deploy");
    expect(second.outcome).toBe("denied");
    expect(second.args_sha256).toBe(hashArgs(secondArgs));
  });

  it("never persists raw secrets from args", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const path = join(dir, "audit.jsonl");
    const log = new AuditLog(path);

    const record = log.record({
      caller: "mcp",
      tier: "write",
      tool: "set_credentials",
      args: {
        token: "tok-super-secret-123",
        credentials: { password: "hunter2-secret" },
        authorization: "Bearer leak-me-456",
      },
      outcome: "ok",
    });

    expect(record.args_sha256).toMatch(/^[0-9a-f]{64}$/);
    const contents = readAllFiles(dir);
    expect(contents.length).toBeGreaterThan(0);
    for (const content of contents) {
      expect(content).not.toContain("tok-super-secret-123");
      expect(content).not.toContain("hunter2-secret");
      expect(content).not.toContain("leak-me-456");
    }
  });

  it("rotates to numbered generations when the max size is exceeded", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const path = join(dir, "audit.jsonl");
    const log = new AuditLog(path, 400);

    for (let i = 0; i < 5; i += 1) {
      log.record({
        caller: "c",
        tier: "t",
        tool: `tool${i}`,
        args: { n: i },
        outcome: `out${i}`,
      });
    }

    const rotated = `${path}.1`;
    expect(existsSync(rotated)).toBe(true);
    expect(statSync(path).size).toBeLessThanOrEqual(400);

    const baseLines = readFileSync(path, "utf8").trimEnd().split("\n");
    const rotatedLines = readFileSync(rotated, "utf8").trimEnd().split("\n");
    const baseRecords = baseLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const rotatedRecords = rotatedLines.map((line) => JSON.parse(line) as Record<string, unknown>);

    const last = baseRecords[baseRecords.length - 1];
    expect(last.caller).toBe("c");
    expect(last.tool).toBe("tool4");
    expect(last.outcome).toBe("out4");
    for (const earlier of rotatedRecords) {
      expect(earlier.tool).not.toBe("tool4");
    }
    expect(rotatedRecords.length).toBeGreaterThan(0);
  });

  it("fromEnv honours AUDIT_LOG_PATH and AUDIT_LOG_MAX_BYTES", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const path = join(dir, "from-env.jsonl");
    const log = AuditLog.fromEnv({ AUDIT_LOG_PATH: path, AUDIT_LOG_MAX_BYTES: "400" });

    for (let i = 0; i < 5; i += 1) {
      log.record({ caller: "c", tier: "t", tool: `tool${i}`, args: { n: i }, outcome: "ok" });
    }

    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(statSync(path).size).toBeLessThanOrEqual(400);
  });

  it("fromEnv falls back to default max bytes for bad values", () => {
    for (const bad of ["", "abc"]) {
      dir = mkdtempSync(join(tmpdir(), "audit-test-"));
      const path = join(dir, "fallback.jsonl");
      const log = AuditLog.fromEnv({ AUDIT_LOG_PATH: path, AUDIT_LOG_MAX_BYTES: bad });

      for (let i = 0; i < 5; i += 1) {
        log.record({ caller: "c", tier: "t", tool: `tool${i}`, args: { n: i }, outcome: "ok" });
      }

      expect(existsSync(path)).toBe(true);
      expect(existsSync(`${path}.1`)).toBe(false);
      expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(5);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates missing parent directories with 0700 and the audit file with 0600", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const logs = join(dir, "nested", "deeper");
    const path = join(logs, "audit.jsonl");
    const log = new AuditLog(path);

    log.record({ caller: "mcp", tier: "read-only", tool: "get_flow", args: {}, outcome: "ok" });

    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(logs).mode & 0o777).toBe(0o700);
  });

  it("refuses an audit path that is a symlink without touching its target", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched");
    const path = join(dir, "audit.jsonl");
    symlinkSync(victim, path);
    const log = new AuditLog(path);

    expect(() =>
      log.record({ caller: "mcp", tier: "read", tool: "get_flow", args: {}, outcome: "ok" }),
    ).toThrow(/symlink/);
    expect(readFileSync(victim, "utf8")).toBe("untouched");
  });

  it("tightens a pre-existing 0644 audit file to 0600 but leaves an existing parent directory alone", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const logs = join(dir, "logs");
    mkdirSync(logs);
    chmodSync(logs, 0o755);
    const path = join(logs, "audit.jsonl");
    writeFileSync(path, "");
    chmodSync(path, 0o644);

    new AuditLog(path).record({ caller: "c", tier: "t", tool: "x", args: {}, outcome: "ok" });

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(logs).mode & 0o777).toBe(0o755);
  });

  it("shifts numbered generations on rotation, keeping older files and dropping only past the cap", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-test-"));
    const path = join(dir, "audit.jsonl");
    const log = new AuditLog(path, 300, 2);

    for (let i = 0; i < 12; i += 1) {
      log.record({ caller: "c", tier: "t", tool: `tool${i}`, args: { n: i }, outcome: "ok" });
    }

    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(`${path}.2`)).toBe(true);
    expect(existsSync(`${path}.3`)).toBe(false);

    const newestRotated = readFileSync(`${path}.1`, "utf8");
    const olderRotated = readFileSync(`${path}.2`, "utf8");
    expect(newestRotated).not.toContain("tool11");
    const newestTool = Number(/"tool":"tool(\d+)"/.exec(newestRotated)?.[1] ?? -1);
    const olderTool = Number(/"tool":"tool(\d+)"/.exec(olderRotated)?.[1] ?? -1);
    expect(newestTool).toBeGreaterThan(olderTool);
  });
});
