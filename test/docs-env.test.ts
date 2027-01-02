import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) results.push(...walkTsFiles(full));
    else if (full.endsWith(".ts")) results.push(full);
  }
  return results;
}

function envVarsInSource(): Set<string> {
  const vars = new Set<string>();
  const directRe = /\b(?:process\.env|env)\.([A-Z][A-Z0-9_]+)\b/g;
  const bracketRe = /\b(?:process\.env|env)\[["']([A-Z][A-Z0-9_]+)["']\]/g;
  const constRe = /export\s+const\s+[A-Z0-9_]+_ENV\s*=\s*["']([A-Z][A-Z0-9_]+)["']/g;

  for (const file of walkTsFiles(join(root, "src"))) {
    const content = readFileSync(file, "utf8");
    for (const re of [directRe, bracketRe, constRe]) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(content)) !== null) {
        if (match[1]) vars.add(match[1]);
      }
    }
  }
  return vars;
}

function envVarsInReadme(): Set<string> {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const start = readme.indexOf("## Configuration");
  if (start === -1) throw new Error("README.md is missing ## Configuration section");
  const rest = readme.slice(start + "## Configuration".length);
  const nextHeading = rest.search(/\n## /);
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);

  const vars = new Set<string>();
  for (const line of section.split("\n")) {
    if (!line.startsWith("|")) continue;
    const match = /^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/.exec(line);
    if (match?.[1]) vars.add(match[1]);
  }
  return vars;
}

describe("README configuration reference", () => {
  it("documents every environment variable read by src/ with no stale entries", () => {
    const inSource = [...envVarsInSource()].sort();
    const inReadme = [...envVarsInReadme()].sort();

    const undocumented = inSource.filter((name) => !inReadme.includes(name));
    const stale = inReadme.filter((name) => !inSource.includes(name));

    expect(undocumented, `Undocumented env vars: ${undocumented.join(", ")}`).toEqual([]);
    expect(stale, `Stale env vars in README: ${stale.join(", ")}`).toEqual([]);
  });
});
