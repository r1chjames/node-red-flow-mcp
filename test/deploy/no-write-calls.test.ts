import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DEPLOY_FILES = [
  new URL("../../src/deploy/state.ts", import.meta.url).pathname,
  new URL("../../src/tools/deploy.ts", import.meta.url).pathname,
];

const CHIT_FILES = [new URL("../../src/chit/client.ts", import.meta.url).pathname, ...DEPLOY_FILES];

const FORBIDDEN: Array<[string, RegExp]> = [
  ["postFlows", /\bpostFlows\b/],
  ["patchNode", /\bpatchNode\b/],
  ["setRuntimeState", /\bsetRuntimeState\b/],
  ["debugToggle", /\bdebugToggle\b/],
  ["installModule", /\binstallModule\b/],
  ["removeModule", /\bremoveModule\b/],
  ["setContext", /\bsetContext\b/],
  ["inject(", /\binject\s*\(/],
  ["Node-RED client import", /from\s+["'][^"']*nodered\/client/],
];

describe("deploy state machine performs no Node-RED writes", () => {
  it("deploy state and deploy tools contain no Node-RED write methods or direct fetch", () => {
    for (const file of DEPLOY_FILES) {
      const text = readFileSync(file, "utf8");
      for (const [label, pattern] of FORBIDDEN) {
        expect(text, `${file} must not contain ${label}`).not.toMatch(pattern);
      }
      expect(text, `${file} must not call fetch directly`).not.toMatch(/\bfetch\s*\(/);
    }
  });

  it("chit client only talks to Chit and imports no Node-RED code", () => {
    for (const file of CHIT_FILES) {
      const text = readFileSync(file, "utf8");
      for (const [label, pattern] of FORBIDDEN) {
        expect(text, `${file} must not contain ${label}`).not.toMatch(pattern);
      }
    }
  });
});
