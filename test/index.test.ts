import { describe, expect, it } from "vitest";
import { resolveTransport } from "../src/index.js";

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
});
