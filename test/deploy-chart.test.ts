import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const chart = join(root, "deploy");
const golden = join(root, "test/fixtures/deploy-chart.golden.yaml");

function helmAvailable(): boolean {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!helmAvailable())("deploy/ reference chart", () => {
  it("passes helm lint", () => {
    const output = execFileSync("helm", ["lint", chart], { cwd: root, encoding: "utf8" });
    expect(output).toContain("0 chart(s) failed");
  });

  it("matches the committed helm template snapshot", () => {
    const rendered = execFileSync("helm", ["template", "node-red-mcp", chart, "--namespace", "smart-home"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(rendered).toBe(readFileSync(golden, "utf8"));
  });
});
