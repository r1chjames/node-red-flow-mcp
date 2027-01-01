import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkJsonata } from "../../src/validate/jsonata.js";

const validateDir = new URL("../../src/validate", import.meta.url).pathname;

describe("src/validate purity", () => {
  it("imports only acorn and local validate modules, and never calls network/fs APIs", () => {
    const files = readdirSync(validateDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    const importRe = /^\s*import\s+(?:type\s+)?(?:[^;]*?\bfrom\s+)?["']([^"']+)["']/gm;
    for (const file of files) {
      const raw = readFileSync(join(validateDir, file), "utf8");
      const source = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      const imports = [...source.matchAll(importRe)].map((m) => m[1]);
      for (const spec of imports) {
        const allowed =
          spec === "acorn" ||
          spec === "../errors.js" ||
          spec === "../draft/types.js" ||
          spec === "../references.js" ||
          spec === "../config/protected.js" ||
          spec === "../nodes.js" ||
          spec === "../nodered/types.js" ||
          spec === "../sensitive.js" ||
          spec.startsWith("./");
        expect(allowed, `${file} imports ${spec}`).toBe(true);
      }
      // No network or filesystem usage beyond imports.
      expect(source, `${file} uses fetch`).not.toMatch(/\bfetch\s*\(/);
      expect(source, `${file} uses WebSocket`).not.toMatch(/\bWebSocket\b/);
      expect(source, `${file} uses fs/http/net imports`).not.toMatch(/node:fs|node:http|node:https|node:net/);
    }
  });
});

describe("checkJsonata", () => {
  it("accepts common valid expressions", () => {
    for (const expr of [
      "payload",
      "payload.temperature",
      "$sum(items.(price * quantity))",
      "$map(payload, function($v) { $v * 2 })",
      "payload > 5 ? 'hot' : 'cold'",
      "items[price > 10].name",
      "a := 1; a + 2",
      '$string(payload."odd key")',
      "*",
      "payload.*",
      "$.*",
      "**.name",
      "/* leading */ payload /* trailing */ .value",
      "a / b",
      "a % b",
      "a * b",
    ]) {
      expect(checkJsonata(expr), expr).toEqual({ ok: true });
    }
  });

  it("rejects unbalanced brackets, unterminated strings, empty brackets and dangling operators", () => {
    for (const expr of [
      "payload.(",
      "items[0",
      "{ a: 1",
      "foo)",
      "'unterminated",
      "a +",
      "(",
      ")",
      "a ? : b",
      "a /",
      "/ b",
      "/* unterminated",
    ]) {
      expect(checkJsonata(expr).ok, expr).toBe(false);
    }
  });

  it("passes through non-string and empty values", () => {
    expect(checkJsonata(undefined).ok).toBe(true);
    expect(checkJsonata("").ok).toBe(true);
    expect(checkJsonata("   ").ok).toBe(true);
  });
});
