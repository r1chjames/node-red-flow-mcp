import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { warnUnresolvedProtectedFlows } from "../src/config/protected.js";
import { createMcpServer, startHttpServer } from "../src/server.js";
describe("http server", () => {
  let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "server-test-"));
    const clients = join(tmp, "clients.json");
    writeFileSync(clients, JSON.stringify([{ token: "test-token", client: "test", tier: "read" }]));
    process.env.MCP_CLIENTS_FILE = clients;
    process.env.AUDIT_LOG_PATH = join(tmp, "audit.jsonl");
  });

  afterEach(async () => {
    delete process.env.MCP_CLIENTS_FILE;
    delete process.env.AUDIT_LOG_PATH;
    rmSync(tmp, { recursive: true, force: true });
    if (!http) return;
    await new Promise((resolve) => http?.close(resolve));
    http = undefined;
  });

  it("serves /healthz and 404s unknown paths", async () => {
    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", name: "node-red-flow-mcp" });

    const missing = await fetch(`http://127.0.0.1:${port}/not-a-route`);
    expect(missing.status).toBe(404);
  });

  it("rejects a second server on a port that is already bound", async () => {
    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;

    await expect(startHttpServer(port)).rejects.toThrow(/EADDRINUSE/);
  });

  it("answers 413 to a POST /mcp body over 1 MiB with a valid bearer token", async () => {
    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pad: "x".repeat(1024 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it("exposes tools registered through the startHttpServer hook over /mcp", async () => {
    http = await startHttpServer(0, (registrar) => {
      registrar.registerTool({
        name: "http_ping",
        description: "registered for the HTTP transport",
        tier: "read",
        inputSchema: { note: z.string() },
        handler: (args) => ({ content: [{ type: "text", text: `pong:${String(args.note)}` }] }),
      });
    });
    const { port } = http.address() as AddressInfo;

    const client = new Client({ name: "http-test-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: "Bearer test-token" } },
    });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(["http_ping"]);
      const called = await client.callTool({ name: "http_ping", arguments: { note: "hi" } });
      expect(called.content).toEqual([{ type: "text", text: "pong:hi" }]);
    } finally {
      await client.close();
    }
  });

  it("records rejected authentication without token material", async () => {
    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;

    const missing = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401);
    const wrong = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token-secret" },
    });
    expect(wrong.status).toBe(401);

    const auditPath = join(tmp, "audit.jsonl");
    const auditText = readFileSync(auditPath, "utf8");
    const records = auditText
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(record).toMatchObject({
        caller: "unauthenticated",
        tier: "none",
        tool: "http",
        outcome: "unauthorized",
      });
    }
    expect(auditText).not.toContain("wrong-token-secret");
  });

  it("registers no tools without a registerTools callback, so it is read-only by default", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // No tools are registered, so the server advertises no tool capability and a
    // tools/list call is refused outright.
    expect(client.getServerCapabilities()?.tools).toBeUndefined();
    await expect(client.listTools()).rejects.toThrow("Method not found");

    await client.close();
    await server.close();
  });
});

describe("protected-flow startup check", () => {
  it("warns for a missing configured tab id at startup and never fails", async () => {
    const warnings: string[] = [];
    const warn = (message: string): void => {
      warnings.push(message);
    };
    const client = {
      getFlows: async () => ({ flows: [{ id: "tab_live", type: "tab", label: "Main" }] }),
    };
    const messages = await warnUnresolvedProtectedFlows({
      env: { NODE_RED_PROTECTED_FLOWS: "tab_missing,tab_live" },
      warn,
      client,
    });
    expect(messages).toEqual([
      "node-red-flow-mcp: protected-flow allowlist configured (2 entries)",
      'node-red-flow-mcp: configured protected flow "tab_missing" matches no live tab or subflow id/label; fix or remove it (NODE_RED_PROTECTED_FLOWS / NODE_RED_PROTECTED_FLOWS_FILE)',
    ]);
    expect(warnings).toEqual(messages);
  });
});
