import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AuditLog, hashArgs } from "../src/audit.js";
import { READ_PROMPTS } from "../src/prompts/read.js";
import {
  createMcpServer,
  ERR_SCHEMA_VALIDATION,
  type CreateMcpServerOptions,
  type ToolRegistrar,
} from "../src/server.js";
import {
  ERR_TIER_FORBIDDEN,
  isTier,
  TierForbiddenError,
  TIERS,
  ToolRegistry,
  tierAllows,
  type Tier,
} from "../src/tiers.js";

interface Connection {
  server: McpServer;
  client: Client;
}

const connections: Connection[] = [];

async function connect(options?: CreateMcpServerOptions): Promise<Connection> {
  const server = createMcpServer(options);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const connection = { server, client };
  connections.push(connection);
  return connection;
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

// The SDK types callTool as CallToolResult | a task result; our tools always answer CallToolResult.
function textOf(result: ToolResult): string {
  const item = (result as CallToolResult).content.find((entry) => entry.type === "text");
  if (!item || item.type !== "text") throw new Error("expected text content");
  return item.text;
}

function jsonOf(result: ToolResult): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

function registerTools(registrar: ToolRegistrar): void {
  registrar.registerTool({
    name: "fake_stage",
    description: "fake stage tool",
    tier: "stage",
    inputSchema: { flow_id: z.string() },
    handler: () => ({ content: [{ type: "text", text: "staged" }] }),
  });
  registrar.registerTool({
    name: "fake_read_secret",
    description: "fake read tool with a secret argument",
    tier: "read",
    inputSchema: { secret: z.string() },
    handler: () => ({ content: [{ type: "text", text: "secret-ok" }] }),
  });
}

function readAuditLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("tiers", () => {
  let tmp: string;
  let savedClientsFile: string | undefined;
  let savedAuditPath: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tiers-test-"));
    savedClientsFile = process.env.MCP_CLIENTS_FILE;
    savedAuditPath = process.env.AUDIT_LOG_PATH;
    process.env.AUDIT_LOG_PATH = join(tmp, "audit.jsonl");
  });

  afterEach(async () => {
    while (connections.length > 0) {
      const connection = connections.pop();
      if (!connection) continue;
      await connection.client.close();
      await connection.server.close();
    }
    rmSync(tmp, { recursive: true, force: true });
    if (savedClientsFile === undefined) delete process.env.MCP_CLIENTS_FILE;
    else process.env.MCP_CLIENTS_FILE = savedClientsFile;
    if (savedAuditPath === undefined) delete process.env.AUDIT_LOG_PATH;
    else process.env.AUDIT_LOG_PATH = savedAuditPath;
  });

  it("tierAllows enforces the read < stage < deploy < admin matrix", () => {
    const matrix: Record<Tier, Record<Tier, boolean>> = {
      read: { read: true, stage: false, deploy: false, admin: false },
      stage: { read: true, stage: true, deploy: false, admin: false },
      deploy: { read: true, stage: true, deploy: true, admin: false },
      admin: { read: true, stage: true, deploy: true, admin: true },
    };

    for (const caller of TIERS) {
      for (const required of TIERS) {
        expect(tierAllows(caller, required), `${caller} -> ${required}`).toBe(matrix[caller][required]);
      }
    }
  });

  it("isTier is true only for the four tier strings", () => {
    for (const tier of TIERS) expect(isTier(tier)).toBe(true);
    for (const value of ["", "READ", "superuser", "readonly", null, undefined, 0, {}, []]) {
      expect(isTier(value)).toBe(false);
    }
  });

  it("ToolRegistry registers, lists, and rejects duplicate registration", () => {
    const registry = new ToolRegistry();
    registry.register("alpha", "read");
    registry.register("beta", "deploy");

    expect(registry.tierOf("alpha")).toBe("read");
    expect(registry.tierOf("beta")).toBe("deploy");
    expect(registry.tierOf("missing")).toBeUndefined();
    expect(registry.list()).toEqual([
      { name: "alpha", tier: "read" },
      { name: "beta", tier: "deploy" },
    ]);

    expect(() => registry.register("alpha", "admin")).toThrow(/already registered/);
  });

  it("ToolRegistry.require returns the required tier when allowed", () => {
    const registry = new ToolRegistry();
    registry.register("tool", "stage");

    expect(registry.require("tool", "stage")).toBe("stage");
    expect(registry.require("tool", "deploy")).toBe("stage");
    expect(registry.require("tool", "admin")).toBe("stage");
  });

  it("ToolRegistry.require throws TierForbiddenError when disallowed", () => {
    const registry = new ToolRegistry();
    registry.register("tool", "deploy");

    let caught: unknown;
    try {
      registry.require("tool", "stage");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TierForbiddenError);
    if (!(caught instanceof TierForbiddenError)) throw new Error("expected TierForbiddenError");
    expect(caught.code).toBe(ERR_TIER_FORBIDDEN);
    expect(caught.tool).toBe("tool");
    expect(caught.required).toBe("deploy");
    expect(caught.callerTier).toBe("stage");
  });

  it("ToolRegistry.require throws TierForbiddenError with required null for unknown tools", () => {
    const registry = new ToolRegistry();

    let caught: unknown;
    try {
      registry.require("never_registered", "admin");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TierForbiddenError);
    if (!(caught instanceof TierForbiddenError)) throw new Error("expected TierForbiddenError");
    expect(caught.code).toBe(ERR_TIER_FORBIDDEN);
    expect(caught.tool).toBe("never_registered");
    expect(caught.required).toBeNull();
    expect(caught.callerTier).toBe("admin");
  });

  it("denies a stage tool to a read-tier client and audits the call", async () => {
    const auditPath = join(tmp, "audit.jsonl");
    const { client } = await connect({
      identity: { client: "reader", tier: "read" },
      audit: new AuditLog(auditPath),
      registerTools,
    });

    const result = await client.callTool({ name: "fake_stage", arguments: { flow_id: "tab_1" } });
    expect(result.isError).toBe(true);
    expect(jsonOf(result)).toMatchObject({
      code: ERR_TIER_FORBIDDEN,
      tool: "fake_stage",
      required_tier: "stage",
      caller_tier: "read",
    });

    const lines = readFileSync(auditPath, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(record).toMatchObject({
      caller: "reader",
      tier: "read",
      tool: "fake_stage",
      outcome: ERR_TIER_FORBIDDEN,
    });
    expect(record.args_sha256).toBe(hashArgs({ flow_id: "tab_1" }));
  });

  it("denies a forbidden tier before schema validation and audits the refusal", async () => {
    const auditPath = join(tmp, "audit.jsonl");
    const { client } = await connect({
      identity: { client: "reader", tier: "read" },
      audit: new AuditLog(auditPath),
      registerTools,
    });

    const result = await client.callTool({ name: "fake_stage", arguments: { flow_id: 123 } });
    expect(result.isError).toBe(true);
    expect(jsonOf(result)).toMatchObject({
      code: ERR_TIER_FORBIDDEN,
      tool: "fake_stage",
      required_tier: "stage",
      caller_tier: "read",
    });

    const records = readAuditLines(auditPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      caller: "reader",
      tier: "read",
      tool: "fake_stage",
      outcome: ERR_TIER_FORBIDDEN,
    });
    expect(records[0].args_sha256).toBe(hashArgs({ flow_id: 123 }));
  });

  it("validates tool arguments with zod after the tier gate and audits schema failures", async () => {
    const auditPath = join(tmp, "audit.jsonl");
    const { client } = await connect({
      identity: { client: "stager", tier: "stage" },
      audit: new AuditLog(auditPath),
      registerTools,
    });

    const result = await client.callTool({ name: "fake_stage", arguments: { flow_id: 123 } });
    expect(result.isError).toBe(true);
    expect(jsonOf(result)).toMatchObject({ code: ERR_SCHEMA_VALIDATION, tool: "fake_stage" });

    const records = readAuditLines(auditPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ tool: "fake_stage", outcome: ERR_SCHEMA_VALIDATION });
  });

  it("returns a successful result unchanged when the audit write fails, logging to stderr", async () => {
    const blocker = join(tmp, "not-a-directory");
    writeFileSync(blocker, "x");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { client } = await connect({
        identity: { client: "stager", tier: "stage" },
        audit: new AuditLog(join(blocker, "audit.jsonl")),
        registerTools,
      });

      const result = await client.callTool({ name: "fake_stage", arguments: { flow_id: "tab_1" } });
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).toBe("staged");
      expect(errorSpy).toHaveBeenCalledWith("node-red-flow-mcp: audit write failed:", expect.anything());
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("writes an intent audit record before a deploy-tier handler and records its outcome", async () => {
    const auditPath = join(tmp, "audit.jsonl");
    const { client } = await connect({
      identity: { client: "deployer", tier: "deploy" },
      audit: new AuditLog(auditPath),
      registerTools: (registrar) => {
        registrar.registerTool({
          name: "fake_deploy",
          description: "fake deploy tool",
          tier: "deploy",
          inputSchema: { flow_id: z.string() },
          handler: () => ({ content: [{ type: "text", text: "deployed" }] }),
        });
      },
    });

    const result = await client.callTool({ name: "fake_deploy", arguments: { flow_id: "tab_1" } });
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toBe("deployed");

    const records = readAuditLines(auditPath);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      caller: "deployer",
      tier: "deploy",
      tool: "fake_deploy",
      outcome: "intent",
      args_sha256: hashArgs({ flow_id: "tab_1" }),
    });
    expect(records[1]).toMatchObject({
      caller: "deployer",
      tier: "deploy",
      tool: "fake_deploy",
      outcome: "ok",
      args_sha256: hashArgs({ flow_id: "tab_1" }),
    });
  });

  it("refuses deploy-tier and admin-tier tools when the audit log cannot be written", async () => {
    const blocker = join(tmp, "not-a-directory");
    writeFileSync(blocker, "x");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn(() => ({ content: [{ type: "text" as const, text: "must not run" }] }));
    try {
      const { client } = await connect({
        identity: { client: "boss", tier: "admin" },
        audit: new AuditLog(join(blocker, "audit.jsonl")),
        registerTools: (registrar) => {
          registrar.registerTool({ name: "fake_deploy", description: "d", tier: "deploy", handler });
          registrar.registerTool({ name: "fake_admin", description: "a", tier: "admin", handler });
        },
      });

      for (const name of ["fake_deploy", "fake_admin"]) {
        const result = await client.callTool({ name, arguments: {} });
        expect(result.isError).toBe(true);
        expect(jsonOf(result)).toMatchObject({ error: "audit_unavailable", tool: name });
      }
      expect(handler).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("hashes args before the handler runs so a mutating handler cannot change the hash", async () => {
    const auditPath = join(tmp, "audit.jsonl");
    const { client } = await connect({
      identity: { client: "stager", tier: "stage" },
      audit: new AuditLog(auditPath),
      registerTools: (registrar) => {
        registrar.registerTool({
          name: "fake_mutator",
          description: "mutates its raw args",
          tier: "stage",
          handler: (args) => {
            args.flow_id = "mutated";
            return { content: [{ type: "text", text: "ok" }] };
          },
        });
      },
    });

    await client.callTool({ name: "fake_mutator", arguments: { flow_id: "original" } });
    const records = readAuditLines(auditPath);
    expect(records[0].args_sha256).toBe(hashArgs({ flow_id: "original" }));
  });

  it("allows a stage tool to a stage-tier client, audits ok, and never stores secrets", async () => {
    const auditPath = join(tmp, "audit.jsonl");
    const { client } = await connect({
      identity: { client: "stager", tier: "stage" },
      audit: new AuditLog(auditPath),
      registerTools,
    });

    const result = await client.callTool({ name: "fake_stage", arguments: { flow_id: "tab_1" } });
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toBe("staged");

    const lines = readFileSync(auditPath, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(record).toMatchObject({ caller: "stager", tier: "stage", tool: "fake_stage", outcome: "ok" });
    expect(record.args_sha256).toBe(hashArgs({ flow_id: "tab_1" }));

    const secretResult = await client.callTool({
      name: "fake_read_secret",
      arguments: { secret: "raw-secret-abc" },
    });
    expect(secretResult.isError).not.toBe(true);

    const auditText = readFileSync(auditPath, "utf8");
    expect(auditText).not.toContain("raw-secret-abc");
    const allRecords = readAuditLines(auditPath);
    expect(allRecords).toHaveLength(2);
    const secretRecord = allRecords[1];
    expect(secretRecord).toMatchObject({
      caller: "stager",
      tier: "stage",
      tool: "fake_read_secret",
      outcome: "ok",
    });
    expect(secretRecord.args_sha256).toBe(hashArgs({ secret: "raw-secret-abc" }));
    expect(secretRecord.args_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("declares read prompts and serves them to a read-tier client", async () => {
    expect(READ_PROMPTS).toEqual({ explain_flow: "read", diagnose_flow: "read" });

    const { client } = await connect({
      identity: { client: "reader", tier: "read" },
      audit: new AuditLog(join(tmp, "audit.jsonl")),
      registerTools,
    });

    const listed = await client.listPrompts();
    const names = listed.prompts.map((prompt) => prompt.name);
    expect(names).toContain("explain_flow");
    expect(names).toContain("diagnose_flow");

    const explain = await client.getPrompt({ name: "explain_flow", arguments: { flow_id: "tab_1" } });
    const explainContent = explain.messages[0]?.content;
    if (!explainContent || explainContent.type !== "text") throw new Error("expected text prompt content");
    const explainJson = JSON.parse(explainContent.text) as Record<string, unknown>;
    expect(explainJson).toMatchObject({
      status: "tools_unavailable",
      prompt: "explain_flow",
    });
    expect(explainJson.message).toContain("tools unavailable until M1");

    const diagnose = await client.getPrompt({
      name: "diagnose_flow",
      arguments: { flow_id: "tab_2", symptom: "no output" },
    });
    const diagnoseContent = diagnose.messages[0]?.content;
    if (!diagnoseContent || diagnoseContent.type !== "text") throw new Error("expected text prompt content");
    const diagnoseJson = JSON.parse(diagnoseContent.text) as Record<string, unknown>;
    expect(diagnoseJson).toMatchObject({
      status: "tools_unavailable",
      prompt: "diagnose_flow",
    });
    expect(diagnoseJson.message).toContain("tools unavailable until M1");
  });

  it("createMcpServer() with no options registers no tools but still lists prompts", async () => {
    const { client } = await connect();

    expect(client.getServerCapabilities()?.tools).toBeUndefined();
    const listed = await client.listPrompts();
    const names = listed.prompts.map((prompt) => prompt.name);
    expect(names).toContain("explain_flow");
    expect(names).toContain("diagnose_flow");
  });
});
