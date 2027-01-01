import { describe, expect, it } from "vitest";
import { CommsClient, commsUrlFromBaseUrl } from "../src/comms/client.js";
import { matchingEvents } from "../src/deploy/health.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";

const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const TOKEN = process.env.NODE_RED_TOKEN ?? "";

const NODES: NodeRedNode[] = [
  { id: "tab_comms_it", type: "tab", label: "Comms integration", disabled: false, info: "" },
  {
    id: "fn_comms_status",
    type: "function",
    z: "tab_comms_it",
    name: "Sets a status once",
    func: "return msg;",
    outputs: 1,
    initialize: "node.status({ fill: 'green', shape: 'dot', text: 'connected' });",
    wires: [[]],
  },
  {
    id: "in_comms_tick",
    type: "inject",
    z: "tab_comms_it",
    name: "",
    props: [{ p: "payload" }],
    repeat: "1",
    crontab: "",
    once: true,
    onceDelay: "0.1",
    topic: "",
    payload: '{"password":"IT-SECRET","note":"keep"}',
    payloadType: "json",
    wires: [["fn_comms_error", "db_comms"]],
  },
  {
    id: "fn_comms_error",
    type: "function",
    z: "tab_comms_it",
    name: "",
    func: "node.error('boom');",
    outputs: 1,
    wires: [[]],
  },
  {
    id: "db_comms",
    type: "debug",
    z: "tab_comms_it",
    name: "",
    active: true,
    tosidebar: true,
    console: false,
    tostatus: false,
    complete: "payload",
    targetType: "msg",
    wires: [],
  },
];

// Node-RED runs with adminAuth here, so this covers the real handshake and event format.
describe("/comms events", () => {
  it("delivers retained statuses, runtime errors and redacted debug output", async () => {
    const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
    const before = await client.getFlows();
    await client.postFlows({ rev: before.rev, flows: [...before.flows, ...NODES] });
    const comms = new CommsClient({ url: commsUrlFromBaseUrl(BASE_URL), token: TOKEN });
    try {
      // Connect after the status was set: only the replay can deliver it.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      comms.start();
      expect(await comms.waitForConnected(5_000)).toBe(true);
      expect(comms.buffer.currentStatuses()).toContainEqual(
        expect.objectContaining({
          topic: "status/fn_comms_status",
          data: { text: "connected", fill: "green", shape: "dot" },
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const events = comms.buffer.snapshot();
      const hits = matchingEvents(events, new Set(["fn_comms_error"]));
      expect(hits[0]?.data).toMatchObject({ id: "fn_comms_error", msg: "boom", level: 20 });
      const output = events.find((event) => event.data.id === "db_comms");
      expect(output?.data.msg).toBe('{"password":"[redacted]","note":"keep"}');
      expect(comms.malformedFrames).toBe(0);
    } finally {
      comms.stop();
      const { rev } = await client.getFlows();
      await client.postFlows({ rev, flows: before.flows });
    }
  });
});
