import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ERROR_CODES, ERROR_RECOVERY, McpError, isMcpError } from "../src/errors.js";
import { NodeRedClient, UpstreamError } from "../src/nodered/client.js";
import { startMockNodeRed, type MockNodeRed } from "./mock-nodered.js";

let mock: MockNodeRed | undefined;

afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

async function captureError(p: Promise<unknown>): Promise<McpError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error("expected failure");
}

async function captureUpstreamError(p: Promise<unknown>): Promise<UpstreamError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof UpstreamError) return error;
    throw error;
  }
  throw new Error("expected failure");
}

function createClient(baseUrl: string, token = "test-token"): NodeRedClient {
  return new NodeRedClient({ baseUrl, token });
}

describe("NodeRedClient construction", () => {
  it("rejects missing baseUrl, invalid URL and non-http protocols", () => {
    expect(() => new NodeRedClient({ baseUrl: "", token: "t" })).toThrow(Error);
    expect(() => new NodeRedClient({ baseUrl: "not a url", token: "t" })).toThrow(Error);
    expect(() => new NodeRedClient({ baseUrl: "ftp://127.0.0.1:1", token: "t" })).toThrow(Error);
    expect(() => new NodeRedClient({ baseUrl: "http://127.0.0.1:1", token: "t", timeoutMs: 0 })).toThrow(
      /timeoutMs/,
    );
  });

  it("sends no Authorization header without a token and names the setting on 401", async () => {
    mock = await startMockNodeRed(() => ({ status: 401, body: {} }));
    const err = await captureUpstreamError(new NodeRedClient({ baseUrl: mock.baseUrl }).getSettings());
    expect(mock.requests[0]?.headers.authorization).toBeUndefined();
    expect(err.message).toContain("NODERED_TOKEN");
  });

  it("strips trailing slashes from baseUrl", async () => {
    mock = await startMockNodeRed((req) =>
      req.path === "/settings" ? { body: { httpAdminRoot: "" } } : { status: 404, body: {} },
    );
    const client = createClient(mock.baseUrl + "/");
    await client.getSettings();
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].path).toBe("/settings");
  });
});

describe("NodeRedClient headers", () => {
  it("sends mandatory v2, authorization and accept headers on every call", async () => {
    mock = await startMockNodeRed((req) => {
      if (req.method === "GET" && req.path === "/flows") {
        return { body: { rev: "r1", flows: [{ id: "n1", type: "inject" }] } };
      }
      if (req.method === "POST" && req.path === "/flows") return { body: { rev: "r2" } };
      if (req.path.startsWith("/flow/")) return { body: { id: "f1", nodes: [] } };
      if (req.method === "GET" && req.path === "/nodes") return { body: [] };
      if (req.method === "POST" && req.path === "/nodes") return { body: { module: "m1" } };
      if (req.path.startsWith("/nodes/")) return { status: 204 };
      if (req.path.startsWith("/context/")) return { body: {} };
      if (req.path === "/settings") return { body: { httpAdminRoot: "" } };
      if (req.path === "/diagnostics") return { body: { version: "5.0.10" } };
      if (req.path === "/flows/state") {
        return { body: { state: req.method === "POST" ? "stop" : "start" } };
      }
      if (req.path.startsWith("/inject/")) return { status: 200, body: { status: 200 } };
      if (req.path.startsWith("/debug/")) return { status: 200, body: { status: 200 } };
      return { status: 404, body: {} };
    });
    const client = createClient(mock.baseUrl);

    await client.getFlows();
    await client.getFlow("f1");
    await client.getNodes();
    await client.getContext("global");
    await client.getSettings();
    await client.getDiagnostics();
    await client.getRuntimeState();
    await client.setRuntimeState("stop");
    await client.inject("i1");
    await client.debugToggle("d1", true);
    await client.installModule("m1");
    await client.removeModule("m1");
    await client.postFlows({ flows: [], rev: "r1" });
    await client.patchNode("n1", { name: "x" });

    expect(mock.requests).toHaveLength(15);
    for (const request of mock.requests) {
      expect(request.headers["node-red-api-version"]).toBe("v2");
      expect(request.headers["authorization"]).toBe("Bearer test-token");
      expect(request.headers["accept"]).toBe("application/json");
    }
  });

  it("keeps mandatory headers when request options try to override them", async () => {
    mock = await startMockNodeRed(() => ({ body: { httpAdminRoot: "" } }));
    const client = createClient(mock.baseUrl);
    const request = (
      client as unknown as {
        request: (
          method: string,
          path: string,
          opts?: { headers?: Record<string, string> },
        ) => Promise<unknown>;
      }
    ).request.bind(client);

    await request("GET", "/settings", {
      headers: {
        authorization: "Bearer attacker",
        "node-red-api-version": "v1",
        Accept: "text/plain",
      },
    });

    expect(mock.requests[0].headers["authorization"]).toBe("Bearer test-token");
    expect(mock.requests[0].headers["node-red-api-version"]).toBe("v2");
    expect(mock.requests[0].headers["accept"]).toBe("application/json");
  });
});

describe("NodeRedClient.getFlows", () => {
  it("rejects a response without a rev", async () => {
    mock = await startMockNodeRed(() => ({ body: { flows: [] } }));
    const err = await captureError(createClient(mock.baseUrl).getFlows());
    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(err.message).toMatch(/rev/i);
    expect(err.recovery).toBe(ERROR_RECOVERY.ERR_SCHEMA_VALIDATION);
  });

  it("rejects a response with an empty rev", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "", flows: [] } }));
    const err = await captureError(createClient(mock.baseUrl).getFlows());
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(err.recovery).toBe(ERROR_RECOVERY.ERR_SCHEMA_VALIDATION);
  });

  it("rejects a whitespace-only rev", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "   ", flows: [] } }));
    const err = await captureError(createClient(mock.baseUrl).getFlows());
    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(err.recovery).toBe(ERROR_RECOVERY.ERR_SCHEMA_VALIDATION);
  });

  it("rejects a response missing flows", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r1" } }));
    const err = await captureError(createClient(mock.baseUrl).getFlows());
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(err.message).toMatch(/flows array/i);
  });

  it("rejects a response with non-array flows", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r1", flows: "nope" } }));
    const err = await captureError(createClient(mock.baseUrl).getFlows());
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(err.message).toMatch(/flows array/i);
  });

  it("rejects invalid JSON in a success body", async () => {
    mock = await startMockNodeRed(() => ({ body: "{not json" }));
    const err = await captureError(createClient(mock.baseUrl).getFlows());
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(err.message).toMatch(/invalid JSON/i);
  });

  it("returns rev and flows for a valid response", async () => {
    const body = { rev: "r1", flows: [{ id: "t1", type: "tab" }] };
    mock = await startMockNodeRed(() => ({ body }));
    await expect(createClient(mock.baseUrl).getFlows()).resolves.toEqual(body);
  });
});

describe("NodeRedClient.postFlows", () => {
  it("defaults deployment type to nodes and returns the new rev", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r2" } }));
    const flows = [{ id: "n1", type: "inject" }];
    const result = await createClient(mock.baseUrl).postFlows({ flows, rev: "r1" });

    expect(result).toEqual({ rev: "r2" });
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].headers["node-red-deployment-type"]).toBe("nodes");
    expect(mock.requests[0].body).toEqual({ flows, rev: "r1" });
  });

  it("honours an explicit deployment type", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r2" } }));
    await createClient(mock.baseUrl).postFlows({ flows: [], rev: "r1", deploymentType: "flows" });
    expect(mock.requests[0].headers["node-red-deployment-type"]).toBe("flows");
  });

  it("maps 409 conflict to ERR_STALE_REV without retrying", async () => {
    mock = await startMockNodeRed(() => ({ status: 409, body: { code: "conflict", message: "stale" } }));
    const err = await captureError(createClient(mock.baseUrl).postFlows({ flows: [], rev: "r1" }));
    expect(err.code).toBe("ERR_STALE_REV");
    expect(err.recovery).toBe(ERROR_RECOVERY.ERR_STALE_REV);
    expect(mock.requests).toHaveLength(1);
  });

  it("rejects missing or empty rev before any request", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r2" } }));
    const client = createClient(mock.baseUrl);
    type PostFlowsInput = Parameters<NodeRedClient["postFlows"]>[0];

    const missing = await captureError(client.postFlows({ flows: [] } as unknown as PostFlowsInput));
    expect(missing.code).toBe("ERR_SCHEMA_VALIDATION");

    const empty = await captureError(client.postFlows({ flows: [], rev: "" }));
    expect(empty.code).toBe("ERR_SCHEMA_VALIDATION");

    const reload = await captureError(
      client.postFlows({ flows: [], rev: "r1", deploymentType: "reload" } as unknown as PostFlowsInput),
    );
    expect(reload.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects non-string or blank rev values before any request", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r2" } }));
    const client = createClient(mock.baseUrl);
    type PostFlowsInput = Parameters<NodeRedClient["postFlows"]>[0];

    for (const rev of [123, null, {}, "   "]) {
      const err = await captureError(client.postFlows({ flows: [], rev } as unknown as PostFlowsInput));
      expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    }
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects invalid flows values before any request", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r2" } }));
    const client = createClient(mock.baseUrl);
    type PostFlowsInput = Parameters<NodeRedClient["postFlows"]>[0];

    for (const flows of [undefined, "nope", {}]) {
      const err = await captureError(client.postFlows({ flows, rev: "r1" } as unknown as PostFlowsInput));
      expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    }
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects a response without a rev", async () => {
    mock = await startMockNodeRed(() => ({ body: {} }));
    const err = await captureError(createClient(mock.baseUrl).postFlows({ flows: [], rev: "r1" }));
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
  });

  it("rejects flows containing empty or null credentials before any request", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r2" } }));
    const client = createClient(mock.baseUrl);

    const empty = await captureError(
      client.postFlows({ flows: [{ id: "n1", type: "change", credentials: {} }], rev: "r1" }),
    );
    expect(empty.code).toBe("ERR_CREDENTIAL_RISK");

    const nil = await captureError(
      client.postFlows({ flows: [{ id: "n1", type: "change", credentials: null }], rev: "r1" }),
    );
    expect(nil.code).toBe("ERR_CREDENTIAL_RISK");

    type PostFlowsInput = Parameters<NodeRedClient["postFlows"]>[0];
    const risky = [
      { id: "n1", type: "change", credentials: { password: "" } },
      { id: "n1", type: "change", credentials: { password: null } },
      { id: "n1", type: "change", credentials: [] },
    ];
    for (const flow of risky) {
      const err = await captureError(
        client.postFlows({ flows: [flow], rev: "r1" } as unknown as PostFlowsInput),
      );
      expect(err.code).toBe("ERR_CREDENTIAL_RISK");
    }
    expect(mock.requests).toHaveLength(0);
  });
});

describe("NodeRedClient.getFlow", () => {
  it("url-encodes the flow id", async () => {
    mock = await startMockNodeRed(() => ({ body: { id: "tab 1/x", nodes: [] } }));
    const result = await createClient(mock.baseUrl).getFlow("tab 1/x");
    expect(mock.requests[0].path).toBe("/flow/tab%201%2Fx");
    expect(result).toEqual({ id: "tab 1/x", nodes: [] });
  });
});

describe("NodeRedClient.getNode", () => {
  it("returns the node without credentials", async () => {
    mock = await startMockNodeRed((req) =>
      req.path === "/flows"
        ? {
            body: {
              rev: "r1",
              flows: [
                { id: "n1", type: "function", func: "return msg;", credentials: { password: "hunter2" } },
              ],
            },
          }
        : { status: 404, body: {} },
    );
    const client = createClient(mock.baseUrl);

    const result = await client.getNode("n1");
    expect(result).toMatchObject({ id: "n1", type: "function", func: "return msg;" });
    expect("credentials" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("hunter2");

    const missing = await captureError(client.getNode("missing"));
    expect(missing.code).toBe("ERR_CONFIG_REF_MISSING");
  });
});

describe("NodeRedClient.patchNode", () => {
  it("reads live flows, patches the node and posts with rev", async () => {
    mock = await startMockNodeRed((req) => {
      if (req.method === "GET" && req.path === "/flows") {
        return {
          body: {
            rev: "r1",
            flows: [
              { id: "t1", type: "tab" },
              { id: "n2", type: "change", name: "old", z: "t1" },
            ],
          },
        };
      }
      if (req.method === "POST" && req.path === "/flows") return { body: { rev: "r2" } };
      return { status: 404, body: {} };
    });

    const result = await createClient(mock.baseUrl).patchNode("n2", { name: "new" });
    expect(result).toEqual({ rev: "r2" });
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[1].headers["node-red-deployment-type"]).toBe("nodes");
    expect(mock.requests[1].body).toEqual({
      rev: "r1",
      flows: [
        { id: "t1", type: "tab" },
        { id: "n2", type: "change", name: "new", z: "t1" },
      ],
    });
  });

  it("rejects an empty credentials patch after only the GET", async () => {
    mock = await startMockNodeRed((req) =>
      req.method === "GET" && req.path === "/flows"
        ? { body: { rev: "r1", flows: [{ id: "n2", type: "change", name: "old", z: "t1" }] } }
        : { status: 500, body: {} },
    );

    const err = await captureError(createClient(mock.baseUrl).patchNode("n2", { credentials: {} }));
    expect(err.code).toBe("ERR_CREDENTIAL_RISK");
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].method).toBe("GET");
  });

  it("rejects a missing node after only the GET", async () => {
    mock = await startMockNodeRed(() => ({ body: { rev: "r1", flows: [{ id: "t1", type: "tab" }] } }));
    const err = await captureError(createClient(mock.baseUrl).patchNode("nope", { name: "x" }));
    expect(err.code).toBe("ERR_CONFIG_REF_MISSING");
    expect(mock.requests).toHaveLength(1);
  });

  it("maps a 409 on the write to ERR_STALE_REV", async () => {
    mock = await startMockNodeRed((req) => {
      if (req.method === "GET" && req.path === "/flows") {
        return { body: { rev: "r1", flows: [{ id: "n2", type: "change", name: "old", z: "t1" }] } };
      }
      return { status: 409, body: { code: "conflict", message: "stale" } };
    });
    const err = await captureError(createClient(mock.baseUrl).patchNode("n2", { name: "new" }));
    expect(err.code).toBe("ERR_STALE_REV");
  });
});

describe("NodeRedClient.getNodes", () => {
  it("returns the node set list", async () => {
    const body = [{ id: "node-red", types: ["inject"] }];
    mock = await startMockNodeRed(() => ({ body }));
    const result = await createClient(mock.baseUrl).getNodes();
    expect(mock.requests[0].method).toBe("GET");
    expect(mock.requests[0].path).toBe("/nodes");
    expect(result).toEqual(body);
  });
});

describe("NodeRedClient.getContext", () => {
  it("rejects flow or node scopes without an id and makes no request", async () => {
    mock = await startMockNodeRed(() => ({ body: {} }));
    const err = await captureError(createClient(mock.baseUrl).getContext("flow"));
    expect(err.code).toBe("ERR_SCHEMA_VALIDATION");
    expect(mock.requests).toHaveLength(0);
  });

  it("builds encoded context paths and returns each body", async () => {
    mock = await startMockNodeRed((req) => ({ body: { path: req.path } }));
    const client = createClient(mock.baseUrl);

    const global = await client.getContext("global");
    expect(global).toEqual({ path: "/context/global" });

    const globalKey = await client.getContext("global", undefined, "my key");
    expect(globalKey).toEqual({ path: "/context/global/my%20key" });

    const flow = await client.getContext("flow", "f1");
    expect(flow).toEqual({ path: "/context/flow/f1" });

    const flowKey = await client.getContext("flow", "f1", "k1");
    expect(flowKey).toEqual({ path: "/context/flow/f1/k1" });

    const nodeKey = await client.getContext("node", "n1", "k1");
    expect(nodeKey).toEqual({ path: "/context/node/n1/k1" });

    expect(mock.requests.map((request) => request.path)).toEqual([
      "/context/global",
      "/context/global/my%20key",
      "/context/flow/f1",
      "/context/flow/f1/k1",
      "/context/node/n1/k1",
    ]);
  });
});

describe("NodeRedClient.getSettings and getDiagnostics", () => {
  it("hits /settings and /diagnostics and returns their bodies", async () => {
    mock = await startMockNodeRed((req) => {
      if (req.path === "/settings") return { body: { httpAdminRoot: "" } };
      if (req.path === "/diagnostics") return { body: { version: "5.0.10" } };
      return { status: 404, body: {} };
    });
    const client = createClient(mock.baseUrl);

    const settings = await client.getSettings();
    expect(settings).toEqual({ httpAdminRoot: "" });

    const diagnostics = await client.getDiagnostics();
    expect(diagnostics).toEqual({ version: "5.0.10" });

    expect(mock.requests.map((request) => request.path)).toEqual(["/settings", "/diagnostics"]);
  });
});

describe("NodeRedClient runtime state", () => {
  it("gets and sets runtime state", async () => {
    mock = await startMockNodeRed((req) => ({
      body: { state: req.method === "POST" ? "stop" : "start" },
    }));
    const client = createClient(mock.baseUrl);

    const current = await client.getRuntimeState();
    expect(current).toEqual({ state: "start" });

    const next = await client.setRuntimeState("stop");
    expect(next).toEqual({ state: "stop" });

    expect(mock.requests[0]).toMatchObject({ method: "GET", path: "/flows/state" });
    expect(mock.requests[1]).toMatchObject({ method: "POST", path: "/flows/state" });
    expect(mock.requests[1].body).toEqual({ state: "stop" });
  });
});

describe("NodeRedClient.inject", () => {
  it("sends an empty body without payload and typed props with one", async () => {
    mock = await startMockNodeRed(() => ({ status: 200, body: { status: 200 } }));
    const client = createClient(mock.baseUrl);

    await client.inject("i1");
    await client.inject("i1", { payload: 2500, flag: true, text: "hi", obj: { a: 1 } });

    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[0]).toMatchObject({ method: "POST", path: "/inject/i1" });
    expect(mock.requests[0].body).toEqual({});
    expect(mock.requests[1].body).toEqual({
      __user_inject_props__: [
        { p: "payload", v: 2500, vt: "num" },
        { p: "flag", v: true, vt: "bool" },
        { p: "text", v: "hi", vt: "str" },
        { p: "obj", v: '{"a":1}', vt: "json" },
      ],
    });
  });
});

describe("NodeRedClient.debugToggle", () => {
  it("posts enable or disable", async () => {
    mock = await startMockNodeRed(() => ({ status: 200, body: { status: 200 } }));
    const client = createClient(mock.baseUrl);

    await client.debugToggle("d1", true);
    await client.debugToggle("d1", false);

    expect(mock.requests[0]).toMatchObject({ method: "POST", path: "/debug/d1/enable" });
    expect(mock.requests[1]).toMatchObject({ method: "POST", path: "/debug/d1/disable" });
  });
});

describe("NodeRedClient module management", () => {
  it("installs with and without version and removes modules", async () => {
    mock = await startMockNodeRed((req) => {
      if (req.method === "POST" && req.path === "/nodes") {
        return { body: { module: "node-red-contrib-foo", version: "1.2.3" } };
      }
      return { status: 204 };
    });
    const client = createClient(mock.baseUrl);

    await client.installModule("node-red-contrib-foo", "1.2.3");
    await client.installModule("node-red-contrib-foo");
    await client.removeModule("node-red-contrib-foo");
    const scoped = await client.removeModule("@scope/pkg");

    expect(mock.requests[0].body).toEqual({ module: "node-red-contrib-foo", version: "1.2.3" });
    expect(mock.requests[1].body).toEqual({ module: "node-red-contrib-foo" });
    expect(mock.requests[2]).toMatchObject({ method: "DELETE", path: "/nodes/node-red-contrib-foo" });
    expect(mock.requests[3]).toMatchObject({ method: "DELETE", path: "/nodes/@scope/pkg" });
    expect(scoped).toBeUndefined();
  });
});

describe("NodeRedClient error mapping", () => {
  it.each([
    [400, "ERR_SCHEMA_VALIDATION"],
    [409, "ERR_STALE_REV"],
    [422, "ERR_SCHEMA_VALIDATION"],
  ] as const)("maps HTTP %i to McpError %s", async (status, expected) => {
    mock = await startMockNodeRed(() => ({
      status,
      body: { code: "upstream_code", message: "upstream boom" },
    }));
    const err = await captureError(createClient(mock.baseUrl, "secret-token").getSettings());

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(expected);
    expect(err.recovery).toBe(ERROR_RECOVERY[expected]);
    expect(err.details?.status).toBe(status);
    expect(err.message).toContain("upstream boom");

    const json = err.toJSON();
    expect(JSON.stringify(json)).not.toContain("secret-token");
    expect(Object.keys(json).sort()).toEqual(["code", "details", "message", "recovery"]);
  });

  it.each([401, 403] as const)(
    "reports HTTP %i as Node-RED rejecting the sidecar's admin token",
    async (status) => {
      mock = await startMockNodeRed(() => ({
        status,
        body: { code: "upstream_code", message: "upstream boom" },
      }));
      const err = await captureUpstreamError(createClient(mock.baseUrl, "secret-token").getSettings());
      expect(err).not.toBeInstanceOf(McpError);
      expect(err.name).toBe("UpstreamError");
      expect(err.status).toBe(status);
      expect(err.method).toBe("GET");
      expect(err.path).toBe("/settings");
      expect(err.message).toContain("Node-RED rejected the sidecar's admin token");
      expect(err.message).toContain("not the client tier");
      expect(err.message).toContain("upstream boom");
      expect(err.message).not.toContain("secret-token");
    },
  );

  it.each([404, 410] as const)("reports HTTP %i as not found with method and path", async (status) => {
    mock = await startMockNodeRed(() => ({
      status,
      body: { code: "upstream_code", message: "upstream boom" },
    }));
    const err = await captureUpstreamError(createClient(mock.baseUrl, "secret-token").getSettings());
    expect(err).not.toBeInstanceOf(McpError);
    expect(err.status).toBe(status);
    expect(err.method).toBe("GET");
    expect(err.path).toBe("/settings");
    expect(err.message).toContain("GET /settings");
    expect(err.message).toMatch(/not found/i);
    expect(err.message).toMatch(/wrong route or id/i);
    expect(err.message).not.toMatch(/list_config_nodes/i);
    expect(err.message).not.toContain("secret-token");
  });

  it.each([408, 429] as const)("reports HTTP %i as transient", async (status) => {
    mock = await startMockNodeRed(() => ({
      status,
      body: { code: "upstream_code", message: "upstream boom" },
    }));
    const err = await captureUpstreamError(createClient(mock.baseUrl, "secret-token").getSettings());
    expect(err).not.toBeInstanceOf(McpError);
    expect(err.status).toBe(status);
    expect(err.message).toMatch(/transient/i);
    expect(err.message).not.toContain("secret-token");
  });

  it.each([428, 500, 503] as const)(
    "reports HTTP %i as UpstreamError, not a deploy error",
    async (status) => {
      mock = await startMockNodeRed(() => ({
        status,
        body: { code: "upstream_code", message: "upstream boom" },
      }));
      const err = await captureUpstreamError(createClient(mock.baseUrl, "secret-token").getSettings());
      expect(err).not.toBeInstanceOf(McpError);
      expect(err.status).toBe(status);
      if (status >= 500) {
        expect(err.message).toMatch(/upstream unavailable/i);
      } else {
        expect(err.message).toMatch(/unexpected status/i);
      }
      expect(err.message).not.toContain("ERR_POST_DEPLOY_ERRORS");
      expect(err.message).not.toContain("secret-token");
    },
  );

  it("reports network failures as upstream unavailable transport failure", async () => {
    mock = await startMockNodeRed(() => ({ body: {} }));
    const baseUrl = mock.baseUrl;
    await mock.close();
    mock = undefined;
    const err = await captureUpstreamError(createClient(baseUrl, "secret-token").getSettings());
    expect(err).not.toBeInstanceOf(McpError);
    expect(err.status).toBeUndefined();
    expect(err.method).toBe("GET");
    expect(err.path).toBe("/settings");
    expect(err.message).toMatch(/upstream unavailable/i);
    expect(err.message).toMatch(/transport failure/i);
    expect(err.message).not.toContain("secret-token");
  });
});

describe("error taxonomy", () => {
  it("has 14 unique codes, each with recovery guidance", () => {
    expect(ERROR_CODES).toHaveLength(14);
    expect(new Set(ERROR_CODES).size).toBe(14);
    for (const code of ERROR_CODES) {
      expect(ERROR_RECOVERY[code].length).toBeGreaterThan(0);
    }
  });

  it("McpError is an Error with stable toJSON shape", () => {
    const err = new McpError("ERR_STALE_REV", "x");
    expect(err).toBeInstanceOf(Error);
    expect(isMcpError(err)).toBe(true);

    const json = err.toJSON();
    expect(json).toEqual({
      code: "ERR_STALE_REV",
      message: "x",
      recovery: ERROR_RECOVERY.ERR_STALE_REV,
    });
    expect("details" in json).toBe(false);
  });
});

async function startStallingServer(
  replyDelayMs?: number,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (replyDelayMs === undefined) return; // stalled upstream: never respond
    const timer = setTimeout(() => {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(req.method === "POST" ? { module: "m1" } : {}));
    }, replyDelayMs);
    timer.unref();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("request timeouts", () => {
  it("fails within the configured time when Node-RED stalls", async () => {
    const server = await startStallingServer();
    try {
      const client = new NodeRedClient({ baseUrl: server.baseUrl, token: "t", timeoutMs: 60 });
      const started = Date.now();
      const err = await captureUpstreamError(client.getFlows());
      expect(err.message).toMatch(/timed out after 60ms/);
      expect(err.method).toBe("GET");
      expect(err.path).toBe("/flows");
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await server.close();
    }
  });

  it("gives module installs the longer install timeout", async () => {
    const server = await startStallingServer(150);
    try {
      const client = new NodeRedClient({
        baseUrl: server.baseUrl,
        token: "t",
        timeoutMs: 50,
        installTimeoutMs: 400,
      });
      expect(await client.installModule("m1")).toEqual({ module: "m1" });
    } finally {
      await server.close();
    }
  });
});
