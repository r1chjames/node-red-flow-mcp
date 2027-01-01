import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClientStore } from "../src/auth.js";
import { loadClientsFromEnv, startHttpServer, stdioIdentityFromEnv } from "../src/server.js";

function errorFrom(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("expected function to throw");
}

function fakeRequest(authorization?: string): IncomingMessage {
  return {
    headers: authorization === undefined ? {} : { authorization },
  } as unknown as IncomingMessage;
}

describe("auth", () => {
  let tmp: string;
  let savedClientsFile: string | undefined;
  let savedAuditPath: string | undefined;
  let savedNodeRedToken: string | undefined;
  let savedNodeRedUsername: string | undefined;
  let savedNodeRedPassword: string | undefined;
  let savedMcpToken: string | undefined;
  let http: Server | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "auth-test-"));
    savedClientsFile = process.env.MCP_CLIENTS_FILE;
    savedAuditPath = process.env.AUDIT_LOG_PATH;
    savedNodeRedToken = process.env.NODERED_TOKEN;
    savedNodeRedUsername = process.env.NODERED_USERNAME;
    savedNodeRedPassword = process.env.NODERED_PASSWORD;
    savedMcpToken = process.env.MCP_TOKEN;
  });

  afterEach(async () => {
    if (http) {
      const closing = http;
      http = undefined;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
    rmSync(tmp, { recursive: true, force: true });
    if (savedClientsFile === undefined) delete process.env.MCP_CLIENTS_FILE;
    else process.env.MCP_CLIENTS_FILE = savedClientsFile;
    if (savedAuditPath === undefined) delete process.env.AUDIT_LOG_PATH;
    else process.env.AUDIT_LOG_PATH = savedAuditPath;
    if (savedNodeRedToken === undefined) delete process.env.NODERED_TOKEN;
    else process.env.NODERED_TOKEN = savedNodeRedToken;
    if (savedNodeRedUsername === undefined) delete process.env.NODERED_USERNAME;
    else process.env.NODERED_USERNAME = savedNodeRedUsername;
    if (savedNodeRedPassword === undefined) delete process.env.NODERED_PASSWORD;
    else process.env.NODERED_PASSWORD = savedNodeRedPassword;
    if (savedMcpToken === undefined) delete process.env.MCP_TOKEN;
    else process.env.MCP_TOKEN = savedMcpToken;
  });

  it("maps tokens to client identities across all four tiers", () => {
    const store = ClientStore.fromJson([
      { token: "token-read", client: "reader", tier: "read" },
      { token: "token-stage", client: "stager", tier: "stage" },
      { token: "token-deploy", client: "deployer", tier: "deploy" },
      { token: "token-admin", client: "admin", tier: "admin" },
    ]);

    expect(store.authorize("token-read")).toEqual({ client: "reader", tier: "read" });
    expect(store.authorize("token-stage")).toEqual({ client: "stager", tier: "stage" });
    expect(store.authorize("token-deploy")).toEqual({ client: "deployer", tier: "deploy" });
    expect(store.authorize("token-admin")).toEqual({ client: "admin", tier: "admin" });
    expect(store.authorize(undefined)).toBeUndefined();
    expect(store.authorize("unknown")).toBeUndefined();
  });

  it("validates records without echoing tokens in error messages", () => {
    const invalidTierToken = "secret-invalid-tier-token";
    const invalidTier = errorFrom(() =>
      ClientStore.fromJson([{ token: invalidTierToken, client: "c", tier: "superuser" }]),
    );
    expect(invalidTier.message).toMatch(/tier/);
    expect(invalidTier.message).not.toContain(invalidTierToken);

    const missingToken = errorFrom(() => ClientStore.fromJson([{ client: "c", tier: "read" }]));
    expect(missingToken.message).toMatch(/token/);

    const emptyClientToken = "secret-empty-client-token";
    const emptyClient = errorFrom(() =>
      ClientStore.fromJson([{ token: emptyClientToken, client: "", tier: "read" }]),
    );
    expect(emptyClient.message).toMatch(/client/);
    expect(emptyClient.message).not.toContain(emptyClientToken);

    const nonArrayToken = "secret-non-array-token";
    const nonArray = errorFrom(() => ClientStore.fromJson({ token: nonArrayToken }));
    expect(nonArray.message).toMatch(/array/);
    expect(nonArray.message).not.toContain(nonArrayToken);

    const duplicateToken = "secret-duplicate-token";
    const duplicate = errorFrom(() =>
      ClientStore.fromJson([
        { token: duplicateToken, client: "first", tier: "read" },
        { token: duplicateToken, client: "second", tier: "admin" },
      ]),
    );
    expect(duplicate.message).toMatch(/duplicate/);
    expect(duplicate.message).not.toContain(duplicateToken);
  });

  it("loads a clients file and reports the missing path", () => {
    const path = join(tmp, "clients.json");
    writeFileSync(path, JSON.stringify([{ token: "file-token", client: "file-client", tier: "stage" }]));

    const store = ClientStore.loadFile(path);
    expect(store.authorize("file-token")).toEqual({ client: "file-client", tier: "stage" });

    const missingPath = join(tmp, "missing-clients.json");
    const err = errorFrom(() => ClientStore.loadFile(missingPath));
    expect(err.message).toContain(missingPath);
  });

  it("authorizes bearer tokens on requests", () => {
    const store = ClientStore.fromJson([{ token: "request-token", client: "reader", tier: "read" }]);

    expect(store.authorizeRequest(fakeRequest("Bearer request-token"))).toEqual({
      client: "reader",
      tier: "read",
    });
    expect(store.authorizeRequest(fakeRequest("bearer request-token"))).toEqual({
      client: "reader",
      tier: "read",
    });
    expect(store.authorizeRequest(fakeRequest("BEARER request-token"))).toEqual({
      client: "reader",
      tier: "read",
    });
    expect(store.authorizeRequest(fakeRequest())).toBeUndefined();
    expect(store.authorizeRequest(fakeRequest("Basic dXNlcjpwYXNz"))).toBeUndefined();
    expect(store.authorizeRequest(fakeRequest("Bearer wrong-token"))).toBeUndefined();
  });

  it("enforces bearer auth on the HTTP endpoint", async () => {
    const clientsPath = join(tmp, "clients.json");
    writeFileSync(clientsPath, JSON.stringify([{ token: "read-token-abc", client: "reader", tier: "read" }]));
    process.env.MCP_CLIENTS_FILE = clientsPath;
    process.env.AUDIT_LOG_PATH = join(tmp, "audit.jsonl");

    http = await startHttpServer(0);
    const { port } = http.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);

    const unauthorized = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain("Bearer");
    expect(await unauthorized.json()).toMatchObject({ error: "unauthorized" });

    const wrongToken = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
      body: "{}",
    });
    expect(wrongToken.status).toBe(401);

    const authorized = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer read-token-abc",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{}",
    });
    expect(authorized.status).not.toBe(401);
    await authorized.text();
  });

  it("fails fast when MCP_CLIENTS_FILE is unset or unreadable", async () => {
    delete process.env.MCP_CLIENTS_FILE;
    await expect(startHttpServer(0)).rejects.toThrow(/MCP_TOKEN .*MCP_CLIENTS_FILE/);

    process.env.MCP_CLIENTS_FILE = join(tmp, "does-not-exist.json");
    await expect(startHttpServer(0)).rejects.toThrow(/failed to read clients file/);
    expect(http).toBeUndefined();
  });

  it("fails fast when Node-RED login env vars are half-configured or conflict", async () => {
    process.env.MCP_TOKEN = "client-token";
    delete process.env.MCP_CLIENTS_FILE;
    process.env.AUDIT_LOG_PATH = join(tmp, "audit.jsonl");

    process.env.NODERED_USERNAME = "admin";
    delete process.env.NODERED_PASSWORD;
    delete process.env.NODERED_TOKEN;
    await expect(startHttpServer(0)).rejects.toThrow(/set together/);

    process.env.NODERED_PASSWORD = "pw";
    process.env.NODERED_TOKEN = "static-token";
    await expect(startHttpServer(0)).rejects.toThrow(/not both/);
    expect(http).toBeUndefined();
  });
});

describe("single-client and stdio settings", () => {
  it("accepts one client from MCP_TOKEN, read-only unless a tier is given", () => {
    expect(loadClientsFromEnv({ MCP_TOKEN: "secret" }).authorize("secret")).toEqual({
      client: "default",
      tier: "read",
    });
    const deploy = loadClientsFromEnv({ MCP_TOKEN: "secret", MCP_TOKEN_TIER: "deploy" });
    expect(deploy.authorize("secret")?.tier).toBe("deploy");
    expect(deploy.authorize("other")).toBeUndefined();
  });

  it("refuses an unknown tier or two sources of clients", () => {
    expect(() => loadClientsFromEnv({ MCP_TOKEN: "secret", MCP_TOKEN_TIER: "root" })).toThrow(
      /MCP_TOKEN_TIER/,
    );
    expect(() => loadClientsFromEnv({ MCP_TOKEN: "secret", MCP_CLIENTS_FILE: "/c.json" })).toThrow(
      /not both/,
    );
  });

  it("keeps stdio read-only unless MCP_STDIO_TIER grants more", () => {
    expect(stdioIdentityFromEnv({}).tier).toBe("read");
    expect(stdioIdentityFromEnv({ MCP_STDIO_TIER: "deploy" })).toEqual({ client: "stdio", tier: "deploy" });
    expect(() => stdioIdentityFromEnv({ MCP_STDIO_TIER: "root" })).toThrow(/MCP_STDIO_TIER/);
  });
});
