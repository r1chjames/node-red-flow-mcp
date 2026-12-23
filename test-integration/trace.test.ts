import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { NodeRedClient } from "../src/nodered/client.js";
import type { NodeRedNode } from "../src/nodered/types.js";
import type { ServerContext, TieredToolDefinition, ToolRegistrar } from "../src/server.js";
import { ToolRegistry } from "../src/tiers.js";
import { registerTraceTools } from "../src/tools/trace.js";

// Runs only in integration.yml against the real Node-RED 5.0.10 container; skips locally without Docker.
const TOKEN = process.env.NODE_RED_TOKEN;
const BASE_URL = (process.env.NODE_RED_URL ?? "http://127.0.0.1:1880").replace(/\/+$/, "");
const integration = TOKEN ? describe : describe.skip;

const TAB_ID = "tab_trace_it";
const INJECT_ID = "inject_trace_it";
const FN1 = "fn_trace_it_1";
const FN2 = "fn_trace_it_2";
const FN3 = "fn_trace_it_3";

interface Hop {
  from_node: string;
  to_node: string;
  port: number | null;
  ts: number;
  summary: string;
}

interface TraceOutput {
  correlated_msg_id: string | null;
  hops: Hop[];
  nodes: string[];
  table: string;
  mermaid: string;
}

function functionNode(id: string, name: string, x: number, next: string | null): NodeRedNode {
  return {
    id,
    type: "function",
    z: TAB_ID,
    name,
    func: "return msg;",
    outputs: 1,
    timeout: 0,
    noerr: 0,
    initialize: "",
    finalize: "",
    libs: [],
    x,
    y: 100,
    wires: [next ? [next] : []],
  };
}

integration("trace_message against the real Node-RED probe plugin", () => {
  it("traces one inject message across three function nodes in hop order", async () => {
    if (!TOKEN) throw new Error("NODE_RED_TOKEN is not set");
    const client = new NodeRedClient({ baseUrl: BASE_URL, token: TOKEN });
    const original = await client.getFlows();
    const work = mkdtempSync(join(tmpdir(), "trace-integration-"));
    const extraNodes: NodeRedNode[] = [
      { id: TAB_ID, type: "tab", label: "Trace integration", disabled: false, info: "" },
      {
        id: INJECT_ID,
        type: "inject",
        z: TAB_ID,
        name: "Trace inject",
        props: [{ p: "payload" }],
        repeat: "",
        crontab: "",
        once: false,
        onceDelay: 0.1,
        topic: "",
        payload: "trace",
        payloadType: "str",
        x: 100,
        y: 100,
        wires: [[FN1]],
      },
      functionNode(FN1, "Trace function 1", 300, FN2),
      functionNode(FN2, "Trace function 2", 500, FN3),
      functionNode(FN3, "Trace function 3", 700, null),
    ];
    let applied = false;
    try {
      await client.postFlows({
        flows: [...original.flows, ...extraNodes],
        rev: original.rev,
        deploymentType: "nodes",
      });
      applied = true;

      const tools = new Map<string, TieredToolDefinition>();
      const registrar: ToolRegistrar = {
        registerTool: (definition) => {
          tools.set(definition.name, definition);
        },
      };
      const context: ServerContext = {
        identity: { client: "integration", tier: "read" },
        audit: new AuditLog(join(work, "audit.jsonl")),
        registry: new ToolRegistry(),
      };
      registerTraceTools(registrar, context, { client });
      const definition = tools.get("trace_message");
      if (!definition) throw new Error("trace_message is not registered");

      const pending = definition.handler({ node_id: INJECT_ID, seconds: 2 }, context);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await client.inject(INJECT_ID);
      const result = (await pending) as CallToolResult;
      expect(result.isError).not.toBe(true);
      const text = result.content.find((item) => item.type === "text");
      if (!text || text.type !== "text") throw new Error("expected a text result");
      const parsed = JSON.parse(text.text) as TraceOutput;

      expect(parsed.correlated_msg_id).toMatch(/^[0-9a-f]{12}$/);
      expect(parsed.hops.map((hop) => [hop.from_node, hop.to_node])).toEqual([
        [INJECT_ID, FN1],
        [FN1, FN2],
        [FN2, FN3],
      ]);
      expect(parsed.hops.every((hop) => hop.port === 0)).toBe(true);
      expect(parsed.hops.every((hop) => typeof hop.summary === "string" && hop.summary.length > 0)).toBe(
        true,
      );
      for (let index = 1; index < parsed.hops.length; index += 1) {
        expect(parsed.hops[index - 1]?.ts).toBeLessThanOrEqual(parsed.hops[index]?.ts ?? 0);
      }
      expect(parsed.nodes).toEqual([INJECT_ID, FN1, FN2, FN3]);
      for (const id of [INJECT_ID, FN1, FN2, FN3]) expect(parsed.table).toContain(id);
      expect(parsed.mermaid).toContain("sequenceDiagram");
      expect((parsed.mermaid.match(/->>/g) ?? []).length).toBeGreaterThanOrEqual(3);

      const alias = parsed.correlated_msg_id;
      if (!alias) throw new Error("expected a correlated_msg_id");
      const aliasResult = (await definition.handler(
        { msg_id: alias, seconds: 1 },
        context,
      )) as CallToolResult;
      expect(aliasResult.isError).not.toBe(true);
      const aliasText = aliasResult.content.find((item) => item.type === "text");
      if (!aliasText || aliasText.type !== "text") throw new Error("expected a text result");
      const aliasParsed = JSON.parse(aliasText.text) as TraceOutput;
      expect(aliasParsed.correlated_msg_id).toBe(alias);
      expect(aliasParsed.hops).toEqual(parsed.hops);
      expect(aliasParsed.hops.map((hop) => [hop.from_node, hop.to_node])).toEqual([
        [INJECT_ID, FN1],
        [FN1, FN2],
        [FN2, FN3],
      ]);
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
      rmSync(work, { recursive: true, force: true });
    }
  });
});
