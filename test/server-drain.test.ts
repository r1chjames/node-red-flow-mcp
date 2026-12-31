import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHttpServer } from "../src/server.js";
import { shutdown } from "../src/shutdown.js";

describe("http drain on shutdown", () => {
  let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "server-drain-"));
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

  it("answers 503 to /mcp once shutdown has been requested while /healthz still answers 200", async () => {
    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;
    shutdown.requestShutdown();

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "shutting_down" });

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
  });
});
