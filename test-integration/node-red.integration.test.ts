import { describe, expect, it } from "vitest";
import { isMcpError } from "../src/errors.js";
import { NodeRedClient } from "../src/nodered/client.js";

const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = process.env.NODE_RED_URL ?? "http://127.0.0.1:1880";

if (!TOKEN) {
  throw new Error("NODE_RED_TOKEN must be set: run through integration.yml or export it locally");
}

const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });

interface CommsMessage {
  auth?: string;
  topic?: string;
  data?: unknown;
}

function parseComms(raw: string): CommsMessage[] {
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as CommsMessage[]) : [parsed as CommsMessage];
}

function nextCommsMessage(ws: WebSocket, timeoutMs = 5000): Promise<CommsMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for /comms message")), timeoutMs);
    ws.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        resolve(parseComms(String(event.data))[0]);
      },
      { once: true },
    );
  });
}

async function openComms(): Promise<WebSocket> {
  const ws = new WebSocket(BASE_URL.replace(/^http/, "ws") + "/comms");
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("comms websocket failed to open")), {
      once: true,
    });
  });
  const ack = nextCommsMessage(ws);
  ws.send(JSON.stringify({ auth: TOKEN }));
  expect(await ack).toEqual({ auth: "ok" });
  return ws;
}

function nextCommsBatch(ws: WebSocket, timeoutMs = 5000): Promise<CommsMessage[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for /comms subscription")), timeoutMs);
    ws.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        resolve(parseComms(String(event.data)));
      },
      { once: true },
    );
  });
}

describe("real Node-RED 5.0.10 container", () => {
  it("serves the seeded flows with a non-empty rev", async () => {
    const { rev, flows } = await client.getFlows();
    expect(rev).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set(flows.map((node) => node.id))).toEqual(
      new Set([
        "tab_integration",
        "cfg_mqtt_fixture",
        "fn_fixture",
        "sw_fixture",
        "mqtt_in_fixture",
        "sf_instance_fixture",
        "subflow_fixture",
        "sf_fn_fixture",
      ]),
    );
  });

  it("round-trips a deploy rev and maps a stale rev to ERR_STALE_REV", async () => {
    const before = await client.getFlows();
    const updated = before.flows.map((node) =>
      node.id === "tab_integration" ? { ...node, label: `Integration fixture ${Date.now()}` } : node,
    );

    const posted = await client.postFlows({ flows: updated, rev: before.rev });
    expect(posted.rev).toMatch(/^[a-f0-9]{64}$/);
    expect(posted.rev).not.toBe(before.rev);

    const after = await client.getFlows();
    expect(after.rev).toBe(posted.rev);
    expect(after.flows.find((node) => node.id === "tab_integration")?.label).toBe(
      updated.find((node) => node.id === "tab_integration")?.label,
    );

    let staleError: unknown;
    try {
      await client.postFlows({ flows: updated, rev: before.rev });
    } catch (error) {
      staleError = error;
    }
    expect(isMcpError(staleError)).toBe(true);
    if (isMcpError(staleError)) {
      expect(staleError.code).toBe("ERR_STALE_REV");
      expect(staleError.details).toMatchObject({ status: 409 });
    }
  });

  it("fetches the palette and finds the fixture node types", async () => {
    const nodes = await client.getNodes();
    expect(Array.isArray(nodes)).toBe(true);
    const types = new Set(nodes.flatMap((node) => node.types ?? []));
    expect(types.has("function")).toBe(true);
    expect(types.has("switch")).toBe(true);
    expect(types.has("mqtt-broker")).toBe(true);
  });

  it("authenticates and subscribes on /comms", async () => {
    const ws = await openComms();
    try {
      const batch = nextCommsBatch(ws);
      ws.send(JSON.stringify({ subscribe: "notification/#" }));
      const messages = await batch;
      expect(
        messages.some(
          (message) => typeof message.topic === "string" && message.topic.startsWith("notification/"),
        ),
      ).toBe(true);
    } finally {
      ws.close();
    }
  });
});
