import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeSetInfo } from "../../src/nodered/types.js";
import { extractInWorker } from "../../src/palette/extract-in-worker.js";
import { extractPalette } from "../../src/palette/extractor.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const html = readFileSync(new URL("../fixtures/palette/nodes.html", import.meta.url), "utf8");
const nodeSets = JSON.parse(
  readFileSync(new URL("../fixtures/palette/nodes-list.json", import.meta.url), "utf8"),
) as NodeSetInfo[];

// Worker threads cannot load the TypeScript sources, so compile the three modules the worker needs.
// The directory sits under node_modules so that `acorn` still resolves.
let dir: string;
const script = (name: string, source: string): URL => {
  writeFileSync(join(dir, name), source);
  return pathToFileURL(join(dir, name));
};

beforeAll(() => {
  dir = mkdtempSync(join(root, "node_modules", ".palette-worker-"));
  mkdirSync(join(dir, "palette"));
  script("package.json", '{"type":"module"}');
  for (const file of ["sensitive", "palette/extractor", "palette/worker"]) {
    const { outputText } = ts.transpileModule(readFileSync(join(root, "src", `${file}.ts`), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    script(`${file}.js`, outputText);
  }
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Starting a thread is slow on a loaded machine.
describe("extractInWorker", { timeout: 20_000 }, () => {
  it("returns the same schemas as the inline extractor", async () => {
    const workerUrl = pathToFileURL(join(dir, "palette", "worker.js"));
    expect(await extractInWorker({ html, nodeSets }, workerUrl)).toEqual(extractPalette(html, nodeSets));
  });

  it("keeps the event loop free while the worker is busy, and times out", async () => {
    const workerUrl = script("busy.js", "for (;;) {}");
    let ticks = 0;
    const interval = setInterval(() => (ticks += 1), 5);
    await expect(extractInWorker({ html, nodeSets }, workerUrl, 300)).rejects.toMatchObject({
      code: "ERR_SCHEMA_VALIDATION",
      message: "could not read the node palette: timed out after 300ms",
    });
    clearInterval(interval);
    expect(ticks).toBeGreaterThan(5);
  });

  it.each([
    ["throws", 'throw new Error("boom")', "boom"],
    ["exits silently", "process.exit(3)", "worker exited without a result (code 3)"],
  ])("rejects with a structured error when the worker %s", async (name, source, reason) => {
    const workerUrl = script(`${name.replaceAll(" ", "-")}.js`, source);
    await expect(extractInWorker({ html, nodeSets }, workerUrl)).rejects.toMatchObject({
      code: "ERR_SCHEMA_VALIDATION",
      message: `could not read the node palette: ${reason}`,
    });
  });
});
