import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DRAFT_DIR = new URL("../../src/draft", import.meta.url).pathname;

function listTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

const FORBIDDEN: Array<[string, RegExp]> = [
  ["write HTTP verb", /\b(POST|PUT|DELETE|PATCH)\b/],
  ["postFlows", /postFlows/],
  ["patchNode", /patchNode/],
  ["setRuntimeState", /setRuntimeState/],
  ["debugToggle", /debugToggle/],
  ["installModule", /installModule/],
  ["removeModule", /removeModule/],
  ["setContext", /setContext/],
  ["inject(", /\binject\s*\(/],
  ["fetch(", /\bfetch\s*\(/],
  ["WebSocket", /WebSocket/],
  ["nodered/client import", /from\s+["'][^"']*nodered\/client/],
];

const ALLOWED_IMPORT =
  /^(?:node:|\.\/|\.\.\/(?:config\/paths|errors|tiers|references|nodes|nodered\/types)(?:\.js)?$)/;

describe("src/draft performs no write calls", () => {
  it("only reads flows via getFlows and imports allowed modules", () => {
    const files = listTsFiles(DRAFT_DIR);
    expect(files.filter((file) => file.endsWith(".ts")).length).toBeGreaterThanOrEqual(3);

    const texts = new Map<string, string>();
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      texts.set(file, text);
      for (const [label, pattern] of FORBIDDEN) {
        expect(text, `${file} must not contain ${label}`).not.toMatch(pattern);
      }
      const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
      for (const specifier of imports) {
        expect(ALLOWED_IMPORT.test(specifier ?? ""), `${file} imports ${specifier}`).toBe(true);
      }
    }

    const session = [...texts.entries()].find(([file]) => file.endsWith("session.ts"));
    expect(session).toBeDefined();
    expect(session?.[1]).toContain("getFlows");
  });
});
