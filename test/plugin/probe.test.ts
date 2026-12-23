import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

interface ProbeRequest {
  query: Record<string, string>;
  authorized?: boolean;
}

interface ProbeResponse {
  statusCode: number;
  body: unknown;
  status(code: number): ProbeResponse;
  json(body: unknown): void;
}

type Middleware = (req: ProbeRequest, res: ProbeResponse, next: () => void) => void;
type Handler = (req: ProbeRequest, res: ProbeResponse) => void;

interface Route {
  method: string;
  path: string;
  middleware: Middleware[];
  handler: Handler;
}

interface ProbeEvent {
  type: string;
  msgid: string;
  from: string | null;
  to: string | null;
  port: number | null;
  ts: number;
  summary: string;
}

interface EventsBody {
  events: ProbeEvent[];
  count: number;
  capacity: number;
}

interface HealthBody {
  status: string;
  events: number;
  capacity: number;
  hooks: string[];
}

interface Stub {
  routes: Route[];
  hookHandlers: Map<string, (payload: unknown) => void>;
  permissionCalls: string[];
  guardCalls: string[];
  mutationCalls: string[];
}

const loadProbe = createRequire(import.meta.url)("../../plugin/index.js") as (red: unknown) => void;

function createStub(): Stub {
  const routes: Route[] = [];
  const hookHandlers = new Map<string, (payload: unknown) => void>();
  const permissionCalls: string[] = [];
  const guardCalls: string[] = [];
  const mutationCalls: string[] = [];

  const authGuard: Middleware = (req, _res, next) => {
    guardCalls.push("guard");
    req.authorized = true;
    next();
  };

  const stub = {
    hooks: {
      add(hookId: string, handler: (payload: unknown) => void) {
        hookHandlers.set(hookId, handler);
      },
    },
    auth: {
      needsPermission(permission: string): Middleware {
        permissionCalls.push(permission);
        return authGuard;
      },
    },
    httpAdmin: {
      get(path: string, ...handlers: Array<Middleware | Handler>) {
        routes.push({
          method: "GET",
          path,
          middleware: handlers.slice(0, -1) as Middleware[],
          handler: handlers[handlers.length - 1] as Handler,
        });
      },
      post(...args: unknown[]) {
        mutationCalls.push(`post:${String(args[0])}`);
      },
      put(...args: unknown[]) {
        mutationCalls.push(`put:${String(args[0])}`);
      },
      delete(...args: unknown[]) {
        mutationCalls.push(`delete:${String(args[0])}`);
      },
      use(...args: unknown[]) {
        mutationCalls.push(`use:${String(args[0])}`);
      },
    },
    nodes: {
      registerType(...args: unknown[]) {
        mutationCalls.push(`registerType:${String(args[0])}`);
      },
      addCredentials() {
        mutationCalls.push("addCredentials");
      },
      deleteCredentials() {
        mutationCalls.push("deleteCredentials");
      },
    },
  };

  loadProbe(stub);
  return { routes, hookHandlers, permissionCalls, guardCalls, mutationCalls };
}

function getHook(stub: Stub, hookId: string): (payload: unknown) => void {
  const handler = stub.hookHandlers.get(hookId);
  if (!handler) throw new Error(`hook ${hookId} was not registered`);
  return handler;
}

function callRoute(
  stub: Stub,
  path: string,
  query: Record<string, string> = {},
): { req: ProbeRequest; res: ProbeResponse } {
  const route = stub.routes.find((candidate) => candidate.path === path);
  if (!route) throw new Error(`route ${path} was not registered`);
  const req: ProbeRequest = { query };
  const res: ProbeResponse = {
    statusCode: 0,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
    },
  };
  for (const middleware of route.middleware) middleware(req, res, () => {});
  route.handler(req, res);
  return { req, res };
}

function asEventsBody(value: unknown): EventsBody {
  if (typeof value !== "object" || value === null || !("events" in value)) {
    throw new Error("expected an events response");
  }
  return value as EventsBody;
}

function asHealthBody(value: unknown): HealthBody {
  if (typeof value !== "object" || value === null || !("status" in value)) {
    throw new Error("expected a health response");
  }
  return value as HealthBody;
}

describe("read-only probe plugin", () => {
  it("keeps a bounded ring buffer and drops the oldest events", () => {
    const stub = createStub();
    const onSend = getHook(stub, "onSend.mcp-probe");
    for (let i = 0; i < 505; i += 1) {
      onSend([
        {
          msg: { _msgid: `msg-${i}`, payload: i },
          source: { id: `node-${i}`, port: 0 },
          destination: { id: "sink" },
          cloneMessage: false,
        },
      ]);
    }

    const { res } = callRoute(stub, "/mcp-probe/events");
    expect(res.statusCode).toBe(200);
    const body = asEventsBody(res.body);
    expect(body.capacity).toBe(500);
    expect(body.count).toBe(500);
    expect(body.events).toHaveLength(500);
    expect(body.events[0]?.from).toBe("node-5");
    expect(body.events[499]?.from).toBe("node-504");
  });

  it("guards every route with nodes.read and registers only read-only GET paths", () => {
    const stub = createStub();
    expect(stub.permissionCalls).toEqual(["nodes.read"]);
    expect(new Set(stub.routes.map((route) => route.path))).toEqual(
      new Set(["/mcp-probe/events", "/mcp-probe/health"]),
    );
    expect(stub.routes.every((route) => route.method === "GET")).toBe(true);
    expect(stub.routes.every((route) => route.middleware.length >= 1)).toBe(true);

    for (const route of stub.routes) {
      const { req } = callRoute(stub, route.path);
      expect(req.authorized).toBe(true);
    }
    expect(stub.guardCalls).toHaveLength(stub.routes.length);
    expect(stub.mutationCalls).toEqual([]);
  });

  it("records hook events without storing message content or mutating messages", () => {
    const stub = createStub();
    const msg = {
      _msgid: "raw-message-id",
      payload: "super-secret-payload",
      credentials: { password: "hunter2" },
    };
    const msgSnapshot = structuredClone(msg);
    const sendEvent = {
      msg,
      source: { id: "node-a", port: 0 },
      destination: { id: "node-b" },
      cloneMessage: false,
    };
    const eventSnapshot = structuredClone(sendEvent);

    getHook(stub, "onSend.mcp-probe")([sendEvent]);
    getHook(stub, "preDeliver.mcp-probe")(sendEvent);
    getHook(stub, "onComplete.mcp-probe")({ msg, error: undefined, node: { id: "node-b" } });

    expect(msg).toEqual(msgSnapshot);
    expect(sendEvent).toEqual(eventSnapshot);

    const body = asEventsBody(callRoute(stub, "/mcp-probe/events").res.body);
    expect(body.events.map((event) => event.type)).toEqual(["send", "deliver", "complete"]);
    const first = body.events[0];
    expect(first).toMatchObject({ type: "send", from: "node-a", to: "node-b", port: 0 });
    expect(first?.ts).toBeTypeOf("number");
    expect(first?.msgid).toMatch(/^[0-9a-f]{12}$/);
    expect(body.events[1]?.msgid).toBe(first?.msgid);
    expect(body.events[2]).toMatchObject({
      type: "complete",
      from: "node-b",
      to: null,
      port: null,
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("super-secret-payload");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("raw-message-id");
    for (const event of body.events) {
      expect(event.summary.length).toBeLessThanOrEqual(120);
    }
  });

  it("filters events by msg_id, node_id and limit, and serves health", () => {
    const stub = createStub();
    const onDeliver = getHook(stub, "preDeliver.mcp-probe");
    onDeliver({
      msg: { _msgid: "msg-a", payload: 1 },
      source: { id: "n1", port: 0 },
      destination: { id: "n2" },
    });
    onDeliver({
      msg: { _msgid: "msg-b", payload: 2 },
      source: { id: "n2", port: 0 },
      destination: { id: "n3" },
    });

    const byMsg = asEventsBody(callRoute(stub, "/mcp-probe/events", { msg_id: "msg-a" }).res.body);
    expect(byMsg.events).toHaveLength(1);
    expect(byMsg.events[0]).toMatchObject({ from: "n1", to: "n2" });

    const byNode = asEventsBody(callRoute(stub, "/mcp-probe/events", { node_id: "n2" }).res.body);
    expect(byNode.events).toHaveLength(2);

    const limited = asEventsBody(callRoute(stub, "/mcp-probe/events", { limit: "1" }).res.body);
    expect(limited.events).toHaveLength(1);
    expect(limited.events[0]).toMatchObject({ from: "n2", to: "n3" });

    const health = asHealthBody(callRoute(stub, "/mcp-probe/health").res.body);
    expect(health.status).toBe("ok");
    expect(health.events).toBe(2);
    expect(health.hooks).toEqual(["onSend", "preDeliver", "onComplete"]);
  });
});
