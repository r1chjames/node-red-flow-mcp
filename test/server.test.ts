import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer, startHttpServer } from "../src/server.js";

describe("bootstrap server", () => {
  let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;

  afterEach(async () => {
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

  it("answers 413 to a POST body over 1 MiB to /mcp", async () => {
    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(1024 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it("registers no tools yet, so it is read-only by default", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // No tools are registered in the bootstrap stub, so the server advertises no
    // tool capability and a tools/list call is refused outright.
    expect(client.getServerCapabilities()?.tools).toBeUndefined();
    await expect(client.listTools()).rejects.toThrow("Method not found");

    await client.close();
    await server.close();
  });
});
