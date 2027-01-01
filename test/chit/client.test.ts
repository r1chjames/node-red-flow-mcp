import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  approvalBindingHash,
  canonicalJson,
  ChitGatewayClient,
  type ChitRequestStatus,
  type FetchLike,
} from "../../src/chit/client.js";

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

interface MockChit {
  url: string;
  requests: RecordedRequest[];
  setStatus(status: ChitRequestStatus, reason?: string): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

async function startMockChit(): Promise<MockChit> {
  const requests: RecordedRequest[] = [];
  let status: ChitRequestStatus = "pending";
  let reason: string | undefined;
  const server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        authorization: req.headers.authorization,
        body: parsed,
      });
      if (req.method === "POST" && req.url === "/actions") {
        send(res, 200, { request_id: "req-1", status: "pending" });
        return;
      }
      if (req.method === "GET" && req.url === "/actions/req-1") {
        send(res, 200, { request_id: "req-1", status, ...(reason ? { reason } : {}) });
        return;
      }
      send(res, 404, { error: "not found" });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("mock chit not listening");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setStatus(next, nextReason) {
      status = next;
      reason = nextReason;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let mock: MockChit | undefined;

afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

describe("approval binding hash", () => {
  it("changes when the diff, base rev or deployment type changes", () => {
    const base = {
      diff: { changed: true, totals: { added: 0, modified: 1, removed: 0 }, flows: [] },
      base_rev: "rev-1",
      deployment_type: "nodes",
    };
    const original = approvalBindingHash(base);
    expect(original).toMatch(/^[0-9a-f]{64}$/);
    expect(approvalBindingHash({ ...base, diff: { ...base.diff, changed: false } })).not.toBe(original);
    expect(approvalBindingHash({ ...base, base_rev: "rev-2" })).not.toBe(original);
    expect(approvalBindingHash({ ...base, deployment_type: "flows" })).not.toBe(original);
    expect(approvalBindingHash({ ...base, credential_digest: "abc123" })).not.toBe(original);
  });

  it("is stable under object key reordering and ignores undefined entries", () => {
    const first = approvalBindingHash({
      diff: { b: 2, a: { y: 1, x: [1, 2] } },
      base_rev: "rev-1",
      deployment_type: "nodes",
    });
    const second = approvalBindingHash({
      deployment_type: "nodes",
      base_rev: "rev-1",
      diff: { a: { x: [1, 2], y: 1 }, b: 2, omitted: undefined },
    });
    expect(first).toBe(second);
    expect(canonicalJson({ b: 1, a: 2, skipped: undefined })).toBe('{"a":2,"b":1}');
  });
});

describe("ChitGatewayClient over HTTP", () => {
  it("requests an action and polls its status with bearer auth", async () => {
    mock = await startMockChit();
    const client = new ChitGatewayClient({ baseUrl: `${mock.url}/`, token: "secret-token" });
    const created = await client.requestAction({
      deploy_id: "dep-1",
      binding_hash: "abc123",
      base_rev: "rev-1",
      deployment_type: "nodes",
      note: "deploy note",
    });
    expect(created).toEqual({ request_id: "req-1", status: "pending" });

    const pending = await client.pollStatus("req-1");
    expect(pending).toEqual({ request_id: "req-1", status: "pending" });

    mock.setStatus("approved");
    expect((await client.pollStatus("req-1")).status).toBe("approved");

    mock.setStatus("denied", "not today");
    expect(await client.pollStatus("req-1")).toEqual({
      request_id: "req-1",
      status: "denied",
      reason: "not today",
    });

    expect(mock.requests[0]).toMatchObject({
      method: "POST",
      path: "/actions",
      authorization: "Bearer secret-token",
      body: {
        action: "deploy_approval",
        deploy_id: "dep-1",
        binding_hash: "abc123",
        base_rev: "rev-1",
        deployment_type: "nodes",
        note: "deploy note",
      },
    });
    expect(mock.requests[1]).toMatchObject({
      method: "GET",
      path: "/actions/req-1",
      authorization: "Bearer secret-token",
    });
  });

  it("sends approval context and parses the echoed binding hash", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetch: FetchLike = async (input, init) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ url: input, body });
      if ((init?.method ?? "GET") === "POST") {
        return new Response(
          JSON.stringify({ request_id: "req-ctx", status: "pending", binding_hash: "hash-a" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ request_id: "req-ctx", status: "approved", binding_hash: "hash-a" }),
        { status: 200 },
      );
    };
    const client = new ChitGatewayClient({ baseUrl: "http://chit.test", token: "t", fetch });
    const created = await client.requestAction({
      deploy_id: "dep-ctx",
      binding_hash: "hash-a",
      base_rev: "rev-1",
      deployment_type: "flows",
      note: "rollback",
      caller: "deployer",
      diff_summary: "1 modified (Test Tab)",
      affected_tabs: ["Test Tab"],
      protected: true,
    });
    expect(created).toEqual({ request_id: "req-ctx", status: "pending", binding_hash: "hash-a" });
    expect(calls[0]?.body).toMatchObject({
      action: "deploy_approval",
      caller: "deployer",
      diff_summary: "1 modified (Test Tab)",
      affected_tabs: ["Test Tab"],
      protected: true,
    });
    const status = await client.pollStatus("req-ctx");
    expect(status).toEqual({ request_id: "req-ctx", status: "approved", binding_hash: "hash-a" });
  });

  it("rejects a non-positive timeoutMs", () => {
    expect(() => new ChitGatewayClient({ baseUrl: "http://127.0.0.1:1", token: "t", timeoutMs: 0 })).toThrow(
      /timeoutMs/,
    );
  });

  it("throws on upstream HTTP errors and unknown statuses", async () => {
    mock = await startMockChit();
    const client = new ChitGatewayClient({ baseUrl: mock.url, token: "secret-token" });
    await expect(client.pollStatus("missing")).rejects.toThrow(/HTTP 404/);

    const badFetch = async () =>
      new Response(JSON.stringify({ request_id: "req-1", status: "weird" }), { status: 200 });
    const weird = new ChitGatewayClient({
      baseUrl: "http://chit.test",
      token: "secret-token",
      fetch: badFetch,
    });
    await expect(weird.pollStatus("req-1")).rejects.toThrow(/unknown status/);
  });
});

describe("chit gateway request timeout", () => {
  it("fails within the configured time when the gateway never responds", async () => {
    const server = createServer(() => {
      // Stalled gateway: accept the request and never respond.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("mock chit not listening");
    try {
      const client = new ChitGatewayClient({
        baseUrl: `http://127.0.0.1:${address.port}`,
        token: "secret-token",
        timeoutMs: 60,
      });
      const started = Date.now();
      await expect(
        client.requestAction({
          deploy_id: "dep-1",
          binding_hash: "h",
          base_rev: "rev-1",
          deployment_type: "nodes",
        }),
      ).rejects.toThrow(/chit gateway request_action timed out after 60ms/);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
