import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { NodeRedClient } from "../src/nodered/client.js";
import { PaletteCache } from "../src/palette/cache.js";
import type { ServerContext, TieredToolDefinition, ToolRegistrar } from "../src/server.js";
import { ToolRegistry } from "../src/tiers.js";
import { registerAdminTools } from "../src/tools/admin.js";
import { registerPaletteTools } from "../src/tools/palette.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const integration = TOKEN ? describe : describe.skip;

interface ToolResponse {
  isError: boolean;
  json: Record<string, unknown>;
}

function parseResult(result: CallToolResult): ToolResponse {
  const text = result.content.find((item) => item.type === "text");
  const raw = text && text.type === "text" ? text.text : "";
  return {
    isError: result.isError === true,
    json: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>),
  };
}

integration("admin module tools against real Node-RED", () => {
  it("installs a published module, reflects its palette schema and removes it with zero users", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const work = mkdtempSync(join(tmpdir(), "modules-integration-"));
    const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
    const cache = new PaletteCache({ source: client });
    const tools = new Map<string, TieredToolDefinition>();
    const registrar: ToolRegistrar = {
      registerTool: (definition) => {
        tools.set(definition.name, definition);
      },
    };
    const context: ServerContext = {
      identity: { client: "integration", tier: "admin" },
      audit: new AuditLog(join(work, "audit.jsonl")),
      registry: new ToolRegistry(),
    };
    registerPaletteTools(registrar, context, { client, cache });
    registerAdminTools(registrar, context, {
      client,
      cache,
      approvalTimeoutMs: 5_000,
      pollIntervalMs: 50,
    });

    const call = async (name: string, args: Record<string, unknown>): Promise<ToolResponse> => {
      const definition = tools.get(name);
      if (!definition) throw new Error(`tool ${name} is not registered`);
      return parseResult(await definition.handler(args, context));
    };

    let moduleInstalled = false;
    try {
      const refused = await call("install_module", { module: "/data/mcp-fixture" });
      expect(refused.isError).toBe(true);
      expect(refused.json.code).toBe("ERR_SCHEMA_VALIDATION");

      const before = await call("get_node_schema", { type: "counter" });
      expect(before.isError).toBe(true);
      expect(before.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");

      const installed = await call("install_module", {
        module: "node-red-contrib-counter",
        version: "0.1.6",
      });
      expect(installed.isError, JSON.stringify(installed.json)).toBe(false);
      expect(installed.json).toMatchObject({
        tool: "install_module",
        module: "node-red-contrib-counter",
        version: "0.1.6",
        installed: true,
      });
      moduleInstalled = true;

      const schema = await call("get_node_schema", { type: "counter" });
      expect(schema.isError, JSON.stringify(schema.json)).toBe(false);
      expect(schema.json).toMatchObject({
        type: "counter",
        module: "node-red-contrib-counter",
      });

      const listed = await call("list_node_types", { module: "node-red-contrib-counter" });
      expect(listed.isError).toBe(false);
      expect(listed.json.node_types).toContainEqual(expect.objectContaining({ type: "counter" }));

      const removed = await call("remove_module", { module: "node-red-contrib-counter" });
      expect(removed.isError, JSON.stringify(removed.json)).toBe(false);
      expect(removed.json).toMatchObject({
        tool: "remove_module",
        module: "node-red-contrib-counter",
        removed: true,
      });
      moduleInstalled = false;

      const gone = await call("get_node_schema", { type: "counter" });
      expect(gone.isError).toBe(true);
      expect(gone.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");
    } finally {
      if (moduleInstalled) {
        try {
          await client.removeModule("node-red-contrib-counter");
        } catch {
          // best-effort cleanup; the container is discarded after the job
        }
      }
      rmSync(work, { recursive: true, force: true });
    }
  });
});
