import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const DATA_DIR = process.env.NODE_RED_DATA_DIR;
const integration = TOKEN ? describe : describe.skip;

const MODULE_DIR = "mcp-fixture";
const CONTAINER_MODULE_PATH = `/data/${MODULE_DIR}`;
const PACKAGE_NAME = "node-red-contrib-mcp-fixture";
const FIXTURE_TYPE = "mcp-fixture";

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

function writeFixtureModule(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: PACKAGE_NAME,
        version: "0.0.1",
        description: "MCP integration fixture node",
        "node-red": { nodes: { [FIXTURE_TYPE]: `${FIXTURE_TYPE}.js` } },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, `${FIXTURE_TYPE}.js`),
    `module.exports = function (RED) {
  function McpFixtureNode(config) {
    RED.nodes.createNode(this, config);
  }
  RED.nodes.registerType("${FIXTURE_TYPE}", McpFixtureNode);
};
`,
  );
  writeFileSync(
    join(dir, `${FIXTURE_TYPE}.html`),
    `<script type="text/javascript">
  RED.nodes.registerType("${FIXTURE_TYPE}", {
    category: "mcp-test",
    defaults: { name: { value: "" } },
    inputs: 1,
    outputs: 1,
  });
</script>
<script type="text/html" data-help-name="${FIXTURE_TYPE}">
  <p>Fixture node installed by the admin module integration test.</p>
</script>
`,
  );
}

integration("admin module tools against real Node-RED", () => {
  it("installs a local fixture module, reflects its palette schema and removes it with zero users", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    if (!DATA_DIR) throw new Error("NODE_RED_DATA_DIR is required for the local module fixture");
    const fixtureDir = join(DATA_DIR, MODULE_DIR);
    rmSync(fixtureDir, { recursive: true, force: true });
    writeFixtureModule(fixtureDir);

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
      const before = await call("get_node_schema", { type: FIXTURE_TYPE });
      expect(before.isError).toBe(true);
      expect(before.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");

      const installed = await call("install_module", { module: CONTAINER_MODULE_PATH });
      expect(installed.isError, JSON.stringify(installed.json)).toBe(false);
      expect(installed.json).toMatchObject({
        tool: "install_module",
        module: CONTAINER_MODULE_PATH,
        installed: true,
      });
      moduleInstalled = true;

      const schema = await call("get_node_schema", { type: FIXTURE_TYPE });
      expect(schema.isError, JSON.stringify(schema.json)).toBe(false);
      expect(schema.json).toMatchObject({
        type: FIXTURE_TYPE,
        module: PACKAGE_NAME,
        category: "mcp-test",
        inputs: 1,
      });

      const listed = await call("list_node_types", { module: PACKAGE_NAME });
      expect(listed.isError).toBe(false);
      expect((listed.json.node_types as Array<{ type: string }>).map((entry) => entry.type)).toContain(
        FIXTURE_TYPE,
      );

      const removed = await call("remove_module", { module: PACKAGE_NAME });
      expect(removed.isError, JSON.stringify(removed.json)).toBe(false);
      expect(removed.json).toMatchObject({
        tool: "remove_module",
        module: PACKAGE_NAME,
        removed: true,
        types: [FIXTURE_TYPE],
      });
      moduleInstalled = false;

      const gone = await call("get_node_schema", { type: FIXTURE_TYPE });
      expect(gone.isError).toBe(true);
      expect(gone.json.code).toBe("ERR_UNKNOWN_NODE_TYPE");
    } finally {
      if (moduleInstalled) {
        try {
          await client.removeModule(PACKAGE_NAME);
        } catch {
          // best-effort cleanup; the container is discarded after the job
        }
      }
      rmSync(fixtureDir, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});
