import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { DraftStore } from "../src/draft/store.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { FlowsResponse, NodeRedNode } from "../src/nodered/types.js";
import { PaletteCache } from "../src/palette/cache.js";
import type { ServerContext, TieredToolDefinition, ToolRegistrar } from "../src/server.js";
import { ToolRegistry } from "../src/tiers.js";
import { registerDraftTools } from "../src/tools/draft.js";
import { registerInspectTools } from "../src/tools/inspect.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const integration = TOKEN ? describe : describe.skip;

const REFS = ["$solar_in", "$debounce", "$hw_temp", "$eval", "$relay_out"] as const;
const TAB_ID = "tab_hot_water";
const BROKER_ID = "cfg_mqtt_main";
const BROKER_SECRETS = ["m2-user-secret", "m2-pass-secret"] as const;

const BASE_FLOWS = JSON.parse(
  readFileSync(new URL("./fixtures/m2-base-flows.json", import.meta.url), "utf8"),
) as NodeRedNode[];

const SOLAR_FUNC = [
  "const solar = Number(msg.payload) || 0;",
  "if (solar > 2000) {",
  '  msg.payload = "immersion:on";',
  "} else {",
  '  msg.payload = "immersion:off";',
  "}",
  "return msg;",
].join("\n");

const PATCH_OPS = [
  {
    op: "add_node",
    ref: "$solar_in",
    z: TAB_ID,
    type: "mqtt in",
    fields: { name: "Solar export meter", topic: "solar/export", broker: BROKER_ID },
  },
  {
    op: "add_node",
    ref: "$debounce",
    z: TAB_ID,
    type: "trigger",
    fields: { name: "5 min debounce", op1: "true", duration: "300", topic: "immersion/debounce" },
  },
  {
    op: "add_node",
    ref: "$hw_temp",
    z: TAB_ID,
    type: "mqtt in",
    fields: { name: "Hot water temp", topic: "hot_water/temp", broker: BROKER_ID },
  },
  {
    op: "add_node",
    ref: "$eval",
    z: TAB_ID,
    type: "function",
    fields: { name: "Immersion logic", func: SOLAR_FUNC, outputs: 1 },
  },
  {
    op: "add_node",
    ref: "$relay_out",
    z: TAB_ID,
    type: "mqtt out",
    fields: { name: "Immersion relay", topic: "immersion/relay", broker: BROKER_ID },
  },
  { op: "wire", from: "$solar_in", port: 0, to: "$debounce" },
  { op: "wire", from: "$debounce", port: 0, to: "$eval" },
  { op: "wire", from: "$hw_temp", port: 0, to: "$eval" },
  { op: "wire", from: "$eval", port: 0, to: "$relay_out" },
  {
    op: "create_group",
    z: TAB_ID,
    name: "Solar surplus immersion",
    nodes: [...REFS],
  },
] as const;

interface TranscriptEntry {
  step: number;
  tool: string;
  args: unknown;
  ok: boolean;
  result: unknown;
}

interface RecordedWrite {
  method: string;
  url: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} expected an object, got ${JSON.stringify(value)}`);
  return value;
}

function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} expected an array, got ${JSON.stringify(value)}`);
  return value;
}

function asRecords(value: unknown, label: string): Record<string, unknown>[] {
  return asArray(value, label).map((item, index) => asRecord(item, `${label}[${index}]`));
}

function parseResult(result: CallToolResult): unknown {
  const text = result.content.find((item) => item.type === "text");
  if (!text || text.type !== "text") return null;
  try {
    return JSON.parse(text.text) as unknown;
  } catch {
    return text.text;
  }
}

function formatTranscript(entries: readonly TranscriptEntry[]): string {
  return entries
    .map((entry) => {
      const payload = JSON.stringify(entry.result);
      const clipped = payload.length > 4000 ? `${payload.slice(0, 4000)}…(truncated)` : payload;
      return `${entry.step}. ${entry.tool} ${JSON.stringify(entry.args)} -> ${entry.ok ? "ok" : "ERROR"} ${clipped}`;
    })
    .join("\n");
}

function makeClient(): NodeRedClient {
  if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
  return new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
}

integration("M2 authoring loop against real Node-RED", () => {
  it("drives begin → patch → layout → validate → diff → export, imports into the throwaway instance, and inspect sees the graph", async () => {
    const work = mkdtempSync(join(tmpdir(), "m2-loop-"));
    const store = new DraftStore({ dir: join(work, "drafts"), persist: false, sweepIntervalMs: 0 });
    const client = makeClient();
    const flowsUrl = `${BASE_URL}/flows`;
    const transcript: TranscriptEntry[] = [];
    const originalFetch = globalThis.fetch;
    const writes: RecordedWrite[] = [];
    let originalFlows: NodeRedNode[] | undefined;

    // Wraps fetch so any write anywhere is recorded and can be checked against the throwaway origin.
    const fetchSpy: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") writes.push({ method, url });
      return originalFetch(input, init);
    };
    globalThis.fetch = fetchSpy;

    try {
      const original: FlowsResponse = await client.getFlows();
      originalFlows = original.flows;
      // Replace the container flows with the base fixture for this test; the outer
      // finally restores `originalFlows` so sibling integration tests (export.test.ts)
      // still see the container's seeded tab_integration fixture afterwards.
      const seeded = await client.postFlows({
        flows: BASE_FLOWS,
        rev: original.rev,
        deploymentType: "flows",
      });
      const base = await client.getFlows();
      expect(base.rev).toBe(seeded.rev);
      expect(base.rev).not.toBe(original.rev);

      const palette = new PaletteCache({ source: client });
      const schemaFields: Array<[string, string[]]> = [
        ["mqtt in", ["name", "topic", "broker"]],
        // Real 5.0.10 trigger exposes op1/op2 (+types), duration, units, bytopic,
        // topic; it has no bare `op` or `payload` key in its defaults.
        ["trigger", ["name", "op1", "op2", "duration", "topic"]],
        ["mqtt out", ["name", "topic", "broker"]],
        ["function", ["name", "func", "outputs"]],
      ];
      for (const [type, fields] of schemaFields) {
        const schema = await palette.get(type);
        expect(schema, `live palette schema for ${type}`).toBeDefined();
        if (!schema) continue;
        for (const field of fields) {
          expect(Object.hasOwn(schema.defaults, field), `${type}.${field} in live palette`).toBe(true);
        }
      }
      expect((await palette.get("mqtt in"))?.defaults.broker?.config_type).toBe("mqtt-broker");
      expect((await palette.get("mqtt out"))?.defaults.broker?.config_type).toBe("mqtt-broker");

      const tools = new Map<string, TieredToolDefinition>();
      const registrar: ToolRegistrar = {
        registerTool: (definition) => {
          tools.set(definition.name, definition);
        },
      };
      const context: ServerContext = {
        identity: { client: "integration", tier: "stage" },
        audit: new AuditLog(join(work, "audit.jsonl")),
        registry: new ToolRegistry(),
      };
      registerDraftTools(registrar, context, {
        client,
        store,
        protectedFlows: () => new Set([TAB_ID]),
      });
      registerInspectTools(registrar, context, {
        client,
        protectedTabs: () => new Set([TAB_ID]),
      });

      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const definition = tools.get(name);
        if (!definition) throw new Error(`tool ${name} is not registered`);
        const result = await definition.handler(args, context);
        const parsed = parseResult(result);
        transcript.push({
          step: transcript.length + 1,
          tool: name,
          args,
          ok: result.isError !== true,
          result: parsed,
        });
        if (result.isError === true) {
          throw new Error(`tool ${name} returned an error: ${JSON.stringify(parsed)}`);
        }
        return parsed;
      };

      try {
        const begun = asRecord(
          await call("draft_begin", {
            flow_ids: [TAB_ID],
            description: "Solar export immersion (M2 end-to-end loop)",
          }),
          "draft_begin",
        );
        const draftId = String(begun.draft_id);
        expect(begun.base_rev).toBe(base.rev);
        expect(begun.flow_ids).toEqual([TAB_ID]);

        const patched = asRecord(
          await call("draft_patch", { draft_id: draftId, ops: PATCH_OPS }),
          "draft_patch",
        );
        expect(patched.applied).toBe(PATCH_OPS.length);
        const refs = asRecord(patched.refs, "draft_patch.refs");
        const ids: Record<string, string> = {};
        for (const alias of REFS) {
          const id = refs[alias];
          expect(typeof id, `ref ${alias}`).toBe("string");
          ids[alias] = String(id);
          expect(ids[alias]).toMatch(/^[0-9a-f]{16}$/);
        }

        const layout = asRecord(
          await call("draft_layout", { draft_id: draftId, flow_id: TAB_ID }),
          "draft_layout",
        );
        const placed = asArray(layout.placed_node_ids, "layout.placed_node_ids").map(String);
        for (const alias of REFS) expect(placed).toContain(ids[alias]);
        expect(layout.processed_flow_ids).toEqual([TAB_ID]);

        const validated = asRecord(
          await call("draft_validate", { draft_id: draftId, deployment_type: "nodes" }),
          "draft_validate",
        );
        expect(validated.ok).toBe(true);
        expect(validated.errors).toEqual([]);
        expect(validated.deployment_type).toBe("nodes");
        const blast = asRecord(validated.blast_radius, "validate.blast_radius");
        expect(asRecords(blast.touched_tabs, "blast.touched_tabs").map((tab) => tab.id)).toContain(TAB_ID);
        expect(blast.protected_flow).toBe(true);
        expect(asArray(blast.protected_tabs, "blast.protected_tabs")).toContain(TAB_ID);
        const touchedNodes = asArray(blast.touched_node_ids, "blast.touched_node_ids").map(String);
        for (const alias of REFS) expect(touchedNodes).toContain(ids[alias]);

        const summary = asRecord(
          await call("draft_diff", { draft_id: draftId, format: "summary" }),
          "draft_diff summary",
        );
        expect(summary.changed).toBe(true);
        const tabDiff = asRecords(summary.flows, "summary.flows").find((flow) => flow.flow_id === TAB_ID);
        expect(tabDiff, "diff entry for target tab").toBeDefined();
        const addedIds = asArray(tabDiff?.added, "diff.added").map(String);
        for (const alias of REFS) expect(addedIds).toContain(ids[alias]);

        const detailed = asRecord(
          await call("draft_diff", { draft_id: draftId, format: "detailed" }),
          "draft_diff detailed",
        );
        expect(detailed.changed).toBe(true);

        const mermaid = asRecord(
          await call("draft_diff", { draft_id: draftId, format: "mermaid" }),
          "draft_diff mermaid",
        );
        const mermaidText = String(mermaid.mermaid);
        expect(mermaidText).toContain(ids["$solar_in"]);
        expect(mermaidText).toContain("Solar surplus immersion");

        const exported = asRecord(await call("draft_export", { draft_id: draftId }), "draft_export");
        expect(exported.flow_ids).toEqual([TAB_ID]);
        const exportedFlows = asRecords(exported.flows, "export.flows") as unknown as NodeRedNode[];
        expect(exportedFlows.filter((node) => node.id === BROKER_ID)).toHaveLength(1);
        expect(JSON.stringify(exportedFlows)).not.toContain('"credentials"');

        const exportedById = new Map(exportedFlows.map((node) => [node.id, node] as const));
        expect(exportedById.get(ids["$solar_in"])).toMatchObject({
          type: "mqtt in",
          topic: "solar/export",
          broker: BROKER_ID,
          wires: [[ids["$debounce"]]],
        });
        expect(exportedById.get(ids["$debounce"])).toMatchObject({
          type: "trigger",
          topic: "immersion/debounce",
          wires: [[ids["$eval"]]],
        });
        expect(exportedById.get(ids["$hw_temp"])).toMatchObject({
          type: "mqtt in",
          topic: "hot_water/temp",
          broker: BROKER_ID,
          wires: [[ids["$eval"]]],
        });
        expect(exportedById.get(ids["$eval"])).toMatchObject({
          type: "function",
          func: SOLAR_FUNC,
          wires: [[ids["$relay_out"]]],
        });
        expect(exportedById.get(ids["$relay_out"])).toMatchObject({
          type: "mqtt out",
          topic: "immersion/relay",
          broker: BROKER_ID,
        });
        const group = exportedFlows.find(
          (node) => node.type === "group" && node.name === "Solar surplus immersion",
        );
        expect(group, "exported group").toBeDefined();
        expect(new Set(asArray(group?.nodes, "group.nodes").map(String))).toEqual(
          new Set(Object.values(ids)),
        );

        const discarded = asRecord(await call("draft_discard", { draft_id: draftId }), "draft_discard");
        expect(discarded.discarded).toBe(true);
        expect(discarded.existed).toBe(true);

        // Nothing in the staging loop wrote to Node-RED; only the setup deploy and the import below did.
        expect(writes).toEqual([{ method: "POST", url: flowsUrl }]);

        const deployBase = await client.getFlows();
        expect(deployBase.rev).toBe(base.rev);
        const merged = new Map(base.flows.map((node) => [node.id, node] as const));
        for (const node of exportedFlows) merged.set(node.id, node);
        const posted = await client.postFlows({
          flows: [...merged.values()],
          rev: deployBase.rev,
          deploymentType: "nodes",
        });
        const after = await client.getFlows();
        expect(after.rev).toBe(posted.rev);
        expect(after.rev).not.toBe(deployBase.rev);
        for (const exportedNode of exportedFlows) {
          expect(
            after.flows.find((node) => node.id === exportedNode.id),
            exportedNode.id,
          ).toEqual(exportedNode);
        }

        const afterById = new Map(after.flows.map((node) => [node.id, node] as const));
        for (const alias of REFS) {
          const node = afterById.get(ids[alias]);
          expect(node, `imported ${alias}`).toBeDefined();
          expect(typeof node?.x, `${alias}.x`).toBe("number");
          expect(typeof node?.y, `${alias}.y`).toBe("number");
          expect((node?.x as number) % 20).toBe(0);
          expect((node?.y as number) % 20).toBe(0);
        }
        expect(afterById.get(TAB_ID)?.label).toBe("Hot water");
        expect(afterById.get(ids["$solar_in"])?.wires).toEqual([[ids["$debounce"]]]);
        expect(afterById.get(ids["$debounce"])?.wires).toEqual([[ids["$eval"]]]);
        expect(afterById.get(ids["$hw_temp"])?.wires).toEqual([[ids["$eval"]]]);
        expect(afterById.get(ids["$eval"])?.wires).toEqual([[ids["$relay_out"]]]);

        const listed = asRecord(await call("list_flows", {}), "list_flows");
        const listedTab = asRecords(listed.flows, "list_flows.flows").find((flow) => flow.id === TAB_ID);
        expect(listedTab?.label).toBe("Hot water");
        expect(listedTab?.nodeCount).toBe(REFS.length + 1);

        const graph = asRecord(await call("get_flow", { id: TAB_ID, format: "graph" }), "get_flow graph");
        const graphLines = asArray(graph.lines, "get_flow.lines").map(String);
        expect(graphLines).toContain(`${ids["$solar_in"]} --> ${ids["$debounce"]}`);
        expect(graphLines).toContain(`${ids["$debounce"]} --> ${ids["$eval"]}`);
        expect(graphLines).toContain(`${ids["$hw_temp"]} --> ${ids["$eval"]}`);
        expect(graphLines).toContain(`${ids["$eval"]} --> ${ids["$relay_out"]}`);

        const outline = asRecord(
          await call("get_flow", { id: TAB_ID, format: "outline" }),
          "get_flow outline",
        );
        const outlineNodes = asRecords(outline.nodes, "get_flow.nodes");
        expect(outlineNodes.map((node) => node.id)).toEqual(
          expect.arrayContaining(REFS.map((alias) => ids[alias])),
        );

        const relay = asRecord(await call("get_node", { id: ids["$relay_out"] }), "get_node");
        expect(relay.type).toBe("mqtt out");
        expect(asRecord(relay.config, "get_node.config").topic).toBe("immersion/relay");
        expect(asRecords(relay.referenced_configs, "get_node.referenced_configs")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ field: "broker", id: BROKER_ID, type: "mqtt-broker" }),
          ]),
        );

        const brokerNode = asRecord(await call("get_node", { id: BROKER_ID }), "get_node broker");
        expect(asRecord(brokerNode.credentials_set, "broker.credentials_set")).toEqual({
          user: true,
          password: true,
        });
        for (const secret of BROKER_SECRETS) expect(JSON.stringify(brokerNode)).not.toContain(secret);

        const search = asRecord(await call("search", { query: "immersion", flow: TAB_ID }), "search");
        const matchIds = asRecords(search.matches, "search.matches").map((match) => match.id);
        expect(matchIds).toEqual(expect.arrayContaining([ids["$eval"], ids["$relay_out"]]));

        const configs = asRecord(
          await call("list_config_nodes", { type: "mqtt-broker" }),
          "list_config_nodes",
        );
        const broker = asRecords(configs.config_nodes, "config_nodes").find(
          (entry) => entry.id === BROKER_ID,
        );
        expect(broker, "fixture broker config node").toBeDefined();
        expect(Number(broker?.ref_count)).toBeGreaterThanOrEqual(3);
        expect(asRecord(broker?.credentials_set, "broker list credentials_set")).toEqual({
          user: true,
          password: true,
        });
        for (const secret of BROKER_SECRETS) expect(JSON.stringify(configs)).not.toContain(secret);
        expect(writes).toEqual([
          { method: "POST", url: flowsUrl },
          { method: "POST", url: flowsUrl },
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }

      expect(writes.length).toBeGreaterThanOrEqual(2);
      for (const write of writes) {
        expect(write.method).toBe("POST");
        expect(write.url).toBe(flowsUrl);
        expect(new URL(write.url).origin).toBe(new URL(BASE_URL).origin);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\n\nTool-call transcript:\n${formatTranscript(transcript)}`, {
        cause: error,
      });
    } finally {
      // Restore in the outermost finally so an early failure (e.g. a palette assertion)
      // cannot leave the shared container mutated for the sibling integration tests.
      if (originalFlows !== undefined) {
        try {
          const latest = await client.getFlows();
          await client.postFlows({ flows: originalFlows, rev: latest.rev, deploymentType: "flows" });
        } catch {
          // best-effort restore; the container is discarded after the job
        }
      }
      globalThis.fetch = originalFetch;
      store.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});
