import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkProtectedFlows,
  isProtectedFlowNode,
  PROTECTED_FLOWS_ENV,
  PROTECTED_FLOWS_FILE_ENV,
  protectedFlows,
  warnUnresolvedProtectedFlows,
  type ProtectedFlowClient,
} from "../../src/config/protected.js";

describe("protected flows allowlist", () => {
  const dirs: string[] = [];

  function tempFile(name: string, content?: string): string {
    const dir = mkdtempSync(join(tmpdir(), "protected-flows-test-"));
    dirs.push(dir);
    const path = join(dir, name);
    if (content !== undefined) writeFileSync(path, content, "utf8");
    return path;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty allowlist when nothing is configured", () => {
    expect(protectedFlows({})).toEqual(new Set());
    expect(isProtectedFlowNode({ id: "tab_hot", label: "Hot Water" }, protectedFlows({}))).toBe(false);
  });

  it("parses comma-separated env entries, trimming, dropping blanks and deduping", () => {
    const env = { [PROTECTED_FLOWS_ENV]: " tab_hot , Hot Water ,, tab_hot " };
    expect([...protectedFlows(env)]).toEqual(["tab_hot", "Hot Water"]);
  });

  it("parses file JSON array and ids/labels object, with file winning over env", () => {
    const arrayFile = tempFile("array.json", JSON.stringify(["tab_a", "Tab A", "tab_a", " "]));
    const arrayEnv = {
      [PROTECTED_FLOWS_FILE_ENV]: arrayFile,
      [PROTECTED_FLOWS_ENV]: "tab_env",
    };
    expect([...protectedFlows(arrayEnv)]).toEqual(["tab_a", "Tab A"]);

    const objectFile = tempFile(
      "object.json",
      JSON.stringify({ ids: ["tab_a", "tab_b"], labels: ["Label A", "Label A"] }),
    );
    const objectEnv = {
      [PROTECTED_FLOWS_FILE_ENV]: objectFile,
      [PROTECTED_FLOWS_ENV]: "tab_env",
    };
    expect([...protectedFlows(objectEnv)]).toEqual(["tab_a", "tab_b", "Label A"]);
  });

  it("fails closed when the allowlist file is missing, invalid JSON, or malformed", () => {
    const missing = join(tempFile("missing.json"), "nope.json");
    expect(() => protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: missing })).toThrow(/cannot read/);

    const invalid = tempFile("invalid.json", "{not json");
    expect(() => protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: invalid })).toThrow(/not valid JSON/);

    const malformed = tempFile("malformed.json", JSON.stringify({ ids: "tab_hot" }));
    expect(() => protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: malformed })).toThrow(/arrays of strings/);

    const unknownKey = tempFile("unknown-key.json", JSON.stringify({ id: ["heat"] }));
    expect(() => protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: unknownKey })).toThrow(/unknown key/);

    const emptyObject = tempFile("empty-object.json", JSON.stringify({}));
    expect(() => protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: emptyObject })).toThrow(
      /must include an "ids" or "labels" array/,
    );
  });

  it("matches nodes by id, label, name, and protected flag", () => {
    const allowlist = new Set(["tab_hot", "Hot Water"]);
    expect(isProtectedFlowNode({ id: "tab_hot" }, allowlist)).toBe(true);
    expect(isProtectedFlowNode({ id: "tab_1", label: "Hot Water" }, allowlist)).toBe(true);
    expect(isProtectedFlowNode({ id: "tab_2", name: "Hot Water" }, allowlist)).toBe(true);
    expect(isProtectedFlowNode({ id: "tab_3", protected: true }, allowlist)).toBe(true);
    expect(isProtectedFlowNode({ id: "tab_other", label: "Solar" }, allowlist)).toBe(false);
  });

  it("warns exactly for unmatched entries against live tabs and subflows", async () => {
    const client: ProtectedFlowClient = {
      getFlows: vi.fn(async () => ({
        flows: [
          { id: "tab_hot", type: "tab", label: "Hot Water" },
          { id: "tab_solar", type: "tab", label: "Solar" },
          { id: "sf_util", type: "subflow", name: "Utility" },
          { id: "n1", type: "inject", z: "tab_hot" },
        ],
      })),
    };
    const env = { [PROTECTED_FLOWS_ENV]: "tab_gone, Old Label, tab_hot, Hot Water, Solar, sf_util" };
    const warnings: string[] = [];
    const result = await checkProtectedFlows(client, { env, warn: (m) => warnings.push(m) });
    expect(result).toHaveLength(2);
    expect(warnings).toEqual(result);
    expect(result[0]).toContain('"tab_gone"');
    expect(result[1]).toContain('"Old Label"');
    expect(result.join("\n")).not.toContain('"tab_hot"');

    const resolvedEnv = { [PROTECTED_FLOWS_ENV]: "tab_hot, Hot Water, Solar, sf_util" };
    const resolvedWarnings: string[] = [];
    const resolved = await checkProtectedFlows(client, {
      env: resolvedEnv,
      warn: (m) => resolvedWarnings.push(m),
    });
    expect(resolved).toEqual([]);
    expect(resolvedWarnings).toEqual([]);
  });

  it("warnUnresolvedProtectedFlows is a no-op without an allowlist", async () => {
    const getFlows = vi.fn();
    const warn = vi.fn();
    const warnings = await warnUnresolvedProtectedFlows({
      env: {},
      warn,
      client: { getFlows },
    });
    expect(warnings).toEqual([]);
    expect(getFlows).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warnUnresolvedProtectedFlows warns and skips when NODERED_TOKEN is missing", async () => {
    const warn = vi.fn();
    const warnings = await warnUnresolvedProtectedFlows({
      env: { [PROTECTED_FLOWS_ENV]: "tab_hot" },
      warn,
    });
    expect(warnings).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("NODERED_TOKEN");
  });

  it("warnUnresolvedProtectedFlows checks an injected client once and returns warnings", async () => {
    const getFlows = vi.fn(async () => ({
      flows: [{ id: "tab_hot", type: "tab", label: "Hot Water" }],
    }));
    const warnings: string[] = [];
    const result = await warnUnresolvedProtectedFlows({
      env: { [PROTECTED_FLOWS_ENV]: "tab_hot, tab_gone" },
      warn: (m) => warnings.push(m),
      client: { getFlows },
    });
    expect(getFlows).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
    expect(result[0]).toContain('"tab_gone"');
    expect(warnings).toEqual(result);
  });
});
