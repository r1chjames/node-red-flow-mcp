import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_FLOWS_PROTECTED,
  checkProtectedFlows,
  isProtectedFlowNode,
  PROTECTED_FLOWS_ENV,
  PROTECTED_FLOWS_FILE_ENV,
  PROTECTED_FLOWS_OPT_OUT,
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

  it("fails closed when the allowlist is unset or empty", () => {
    const envs = [{}, { [PROTECTED_FLOWS_ENV]: "" }, { [PROTECTED_FLOWS_ENV]: " , , " }];
    for (const env of envs) {
      const allowlist = protectedFlows(env);
      expect(allowlist).toEqual(new Set([ALL_FLOWS_PROTECTED]));
      expect(isProtectedFlowNode({ id: "tab_any", label: "Anything" }, allowlist)).toBe(true);
    }
  });

  it("disables protection only with the explicit inline opt-out", () => {
    const env = { [PROTECTED_FLOWS_ENV]: " NONE " };
    const allowlist = protectedFlows(env);
    expect(allowlist).toEqual(new Set());
    expect(PROTECTED_FLOWS_OPT_OUT).toBe("none");
    expect(isProtectedFlowNode({ id: "tab_any", label: "Anything" }, allowlist)).toBe(false);
  });

  it("fails closed for empty file allowlists and ignores inline opt-out when a file is configured", () => {
    const arrayFile = tempFile("empty-array.json", "[]");
    expect(protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: arrayFile, [PROTECTED_FLOWS_ENV]: "none" })).toEqual(
      new Set([ALL_FLOWS_PROTECTED]),
    );

    const objectFile = tempFile("empty-object-allowlist.json", JSON.stringify({ ids: [], labels: [] }));
    expect(protectedFlows({ [PROTECTED_FLOWS_FILE_ENV]: objectFile, [PROTECTED_FLOWS_ENV]: "none" })).toEqual(
      new Set([ALL_FLOWS_PROTECTED]),
    );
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

  it("warnUnresolvedProtectedFlows fails closed without an allowlist", async () => {
    const getFlows = vi.fn();
    const warn = vi.fn();
    const warnings = await warnUnresolvedProtectedFlows({
      env: {},
      warn,
      client: { getFlows },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("failing closed");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(warnings[0]);
    expect(getFlows).not.toHaveBeenCalled();
  });

  it("warnUnresolvedProtectedFlows reports the explicit opt-out without an allowlist", async () => {
    const getFlows = vi.fn();
    const warn = vi.fn();
    const warnings = await warnUnresolvedProtectedFlows({
      env: { [PROTECTED_FLOWS_ENV]: "none" },
      warn,
      client: { getFlows },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("disabled by explicit opt-out");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(warnings[0]);
    expect(getFlows).not.toHaveBeenCalled();
  });

  it("warnUnresolvedProtectedFlows warns and skips when NODERED_TOKEN is missing", async () => {
    const warn = vi.fn();
    const warnings = await warnUnresolvedProtectedFlows({
      env: { [PROTECTED_FLOWS_ENV]: "tab_hot" },
      warn,
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("protected-flow allowlist configured (1 entry)");
    expect(warnings[1]).toContain("NODERED_TOKEN");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(1, warnings[0]);
    expect(warn).toHaveBeenNthCalledWith(2, warnings[1]);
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
    expect(result).toHaveLength(2);
    expect(result[0]).toBe("node-red-flow-mcp: protected-flow allowlist configured (2 entries)");
    expect(result[1]).toContain('"tab_gone"');
    expect(warnings).toHaveLength(2);
    expect(warnings).toEqual(result);
  });
});
