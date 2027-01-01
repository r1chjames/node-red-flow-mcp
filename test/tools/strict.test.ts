import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AuditLog } from "../../src/audit.js";
import {
  createMcpServer,
  STDIO_IDENTITY,
  type ServerContext,
  type TieredToolDefinition,
} from "../../src/server.js";
import { ToolRegistry } from "../../src/tiers.js";
import { registerAllTools } from "../../src/tools/index.js";

let tmp: string;
let cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "strict-args-"));
  cleanup = [];
});

afterEach(async () => {
  for (const fn of cleanup) await fn();
  rmSync(tmp, { recursive: true, force: true });
});

describe("strict tool input schemas", () => {
  it("every registered tool rejects an unknown argument with ERR_SCHEMA_VALIDATION", async () => {
    const definitions: TieredToolDefinition[] = [];
    const context: ServerContext = {
      identity: STDIO_IDENTITY,
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registry: new ToolRegistry(),
    };
    registerAllTools({ registerTool: (definition) => definitions.push(definition) }, context);
    expect(definitions.length).toBeGreaterThan(0);

    for (const definition of definitions) {
      const result = (await definition.handler({ unexpected_argument: true }, context)) as CallToolResult;
      const text = result.content?.find((item) => item.type === "text");
      const payload = JSON.parse(text && text.type === "text" ? text.text : "{}") as Record<string, unknown>;
      expect(result.isError, definition.name).toBe(true);
      expect(payload.code, definition.name).toBe("ERR_SCHEMA_VALIDATION");
      expect(payload.tool, definition.name).toBe(definition.name);
    }
  });

  it("rejects unknown arguments over MCP for a plain registered tool", async () => {
    const server = createMcpServer({
      identity: STDIO_IDENTITY,
      registry: new ToolRegistry(),
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registerTools: (registrar) =>
        registrar.registerTool({
          name: "plain_tool",
          description: "plain tool for strictness test",
          tier: "read",
          inputSchema: { note: z.string() },
          handler: () => ({ content: [{ type: "text", text: "{}" }] }),
        }),
    });
    const client = new Client({ name: "strict-test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });

    const result = (await client.callTool({
      name: "plain_tool",
      arguments: { note: "ok", unexpected_argument: true },
    })) as CallToolResult;
    const text = result.content?.find((item) => item.type === "text");
    const payload = JSON.parse(text && text.type === "text" ? text.text : "{}") as Record<string, unknown>;
    expect(result.isError).toBe(true);
    expect(payload.code).toBe("ERR_SCHEMA_VALIDATION");
  });
});
