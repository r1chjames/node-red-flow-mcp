import { describe, expect, it } from "vitest";
import { NodeRedClient, UpstreamError } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const integration = TOKEN ? describe : describe.skip;

interface ProbeEvent {
  type: string;
  msgid: string;
  from: string | null;
  to: string | null;
  port: number | null;
  ts: number;
  summary: string;
}

interface EventsResponse {
  events: ProbeEvent[];
  count: number;
  capacity: number;
}

interface HealthResponse {
  status: string;
  events: number;
  capacity: number;
  hooks: string[];
}

const TAB_ID = "tab_probe_it";
const INJECT_ID = "inject_probe_it";
const FUNCTION_ID = "fn_probe_it";

function asEvents(value: unknown): EventsResponse {
  if (typeof value !== "object" || value === null || !("events" in value)) {
    throw new Error("expected an events response");
  }
  return value as EventsResponse;
}

function asHealth(value: unknown): HealthResponse {
  if (typeof value !== "object" || value === null || !("status" in value)) {
    throw new Error("expected a health response");
  }
  return value as HealthResponse;
}

integration("read-only RED.hooks probe plugin", () => {
  it("rejects unauthorized requests and records ordered hops from an inject", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
    const authHeaders = { Authorization: `Bearer ${TOKEN}` };

    const unauthorizedEvents = await fetch(`${BASE_URL}/mcp-probe/events`);
    expect(unauthorizedEvents.status).toBe(401);
    const unauthorizedHealth = await fetch(`${BASE_URL}/mcp-probe/health`);
    expect(unauthorizedHealth.status).toBe(401);

    const original = await client.getFlows();
    let applied = false;
    const extraNodes: NodeRedNode[] = [
      { id: TAB_ID, type: "tab", label: "Probe integration", disabled: false, info: "" },
      {
        id: INJECT_ID,
        type: "inject",
        z: TAB_ID,
        name: "Probe inject",
        props: [{ p: "payload" }],
        repeat: "",
        crontab: "",
        once: false,
        onceDelay: 0.1,
        topic: "",
        payload: "",
        payloadType: "date",
        x: 100,
        y: 100,
        wires: [[FUNCTION_ID]],
      },
      {
        id: FUNCTION_ID,
        type: "function",
        z: TAB_ID,
        name: "Probe function",
        func: "return msg;",
        outputs: 1,
        timeout: 0,
        noerr: 0,
        initialize: "",
        finalize: "",
        libs: [],
        x: 300,
        y: 100,
        wires: [[]],
      },
    ];

    try {
      await client.postFlows({
        flows: [...original.flows, ...extraNodes],
        rev: original.rev,
        deploymentType: "nodes",
      });
      applied = true;
      // Node-RED's setFlows returns the new revision before start() registers the
      // nodes, so injecting too early races getNode() and 404s. Poll until the
      // inject is accepted instead of sleeping a fixed amount.
      let injected = false;
      for (let attempt = 0; attempt < 50 && !injected; attempt += 1) {
        try {
          await client.inject(INJECT_ID);
          injected = true;
        } catch (error) {
          // Node-RED may 404 while start() registers the nodes; any other failure must surface.
          const status = error instanceof UpstreamError ? error.status : undefined;
          if (status === 404) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          } else {
            throw error;
          }
        }
      }
      expect(injected).toBe(true);

      const fetchEvents = async (query: string): Promise<EventsResponse> => {
        const res = await fetch(`${BASE_URL}/mcp-probe/events${query}`, { headers: authHeaders });
        expect(res.status).toBe(200);
        return asEvents(await res.json());
      };

      let events: ProbeEvent[] = [];
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const response = await fetchEvents(`?node_id=${INJECT_ID}&limit=20`);
        events = response.events;
        if (events.some((event) => event.type === "send" && event.to === FUNCTION_ID)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      const sendIndex = events.findIndex(
        (event) => event.type === "send" && event.from === INJECT_ID && event.to === FUNCTION_ID,
      );
      const deliverIndex = events.findIndex(
        (event) => event.type === "deliver" && event.from === INJECT_ID && event.to === FUNCTION_ID,
      );
      expect(sendIndex).toBeGreaterThanOrEqual(0);
      expect(deliverIndex).toBeGreaterThan(sendIndex);
      expect(events[sendIndex]).toMatchObject({ port: 0 });
      expect(events[sendIndex]?.msgid).toMatch(/^[0-9a-f]{12}$/);
      expect(events[sendIndex]?.msgid).toBe(events[deliverIndex]?.msgid);
      expect(events.some((event) => event.type === "complete" && event.from === INJECT_ID)).toBe(true);
      for (let i = 1; i < events.length; i += 1) {
        expect(events[i - 1]?.ts).toBeLessThanOrEqual(events[i]?.ts ?? 0);
      }

      const health = await fetch(`${BASE_URL}/mcp-probe/health`, { headers: authHeaders });
      expect(health.status).toBe(200);
      const healthBody = asHealth(await health.json());
      expect(healthBody.status).toBe("ok");
      expect(healthBody.capacity).toBe(500);
      expect(healthBody.hooks).toEqual(["onSend", "preDeliver", "onComplete"]);
    } finally {
      if (applied) {
        try {
          const latest = await client.getFlows();
          await client.postFlows({
            flows: original.flows,
            rev: latest.rev,
            deploymentType: "nodes",
          });
        } catch {
          // Best-effort restore; the container is discarded after the job.
        }
      }
    }
  });
});
