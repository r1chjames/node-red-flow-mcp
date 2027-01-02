import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveTransport } from "../src/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("startup transport selection", () => {
  it("refuses to start when MCP_TRANSPORT is none", () => {
    expect(() => resolveTransport([], { MCP_TRANSPORT: "none" })).toThrow(/refusing to start/);
  });

  it("refuses to start for an unknown MCP_TRANSPORT", () => {
    expect(() => resolveTransport([], { MCP_TRANSPORT: "carrier-pigeon" })).toThrow(/unknown transport/);
  });

  it("selects http by default and honours --stdio and both", () => {
    expect(resolveTransport([], {})).toBe("http");
    expect(resolveTransport(["--stdio"], {})).toBe("stdio");
    expect(resolveTransport([], { MCP_TRANSPORT: "stdio" })).toBe("stdio");
    expect(resolveTransport([], { MCP_TRANSPORT: "both" })).toBe("both");
  });

  it("supports a stdio default for the npx entrypoint and gives CLI flags precedence", () => {
    expect(resolveTransport([], {}, "stdio")).toBe("stdio");
    expect(resolveTransport(["--http"], {}, "stdio")).toBe("http");
    expect(resolveTransport([], { MCP_TRANSPORT: "http" }, "stdio")).toBe("http");
    expect(resolveTransport(["--stdio"], { MCP_TRANSPORT: "http" }, "stdio")).toBe("stdio");
    expect(resolveTransport(["--http"], { MCP_TRANSPORT: "stdio" }, "http")).toBe("http");
  });

  it("refuses conflicting --stdio and --http flags", () => {
    expect(() => resolveTransport(["--stdio", "--http"], {})).toThrow(/not both/);
  });
});

describe("npm package manifest and CLI entrypoint", () => {
  it("is publishable, exposes the npx bin and includes only runtime files", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      private?: boolean;
      bin?: Record<string, string>;
      files?: string[];
      publishConfig?: { access?: string };
    };
    expect(pkg.private).not.toBe(true);
    expect(pkg.bin).toEqual({ "node-red-flow-mcp": "./dist/cli.js" });
    expect(pkg.files).toEqual(["dist", "LICENSE", "README.md"]);
    expect(pkg.publishConfig?.access).toBe("public");
  });

  it("has a Node shebang at the top of src/cli.ts", () => {
    const cli = readFileSync(join(root, "src/cli.ts"), "utf8");
    expect(cli.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });
});
