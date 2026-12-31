import { describe, expect, it } from "vitest";
import { buildDraftExport } from "../../src/diff/index.js";
import type { Draft } from "../../src/draft/types.js";
import { McpError } from "../../src/errors.js";
import type { NodeRedNode } from "../../src/nodered/types.js";

function makeDraft(flowIds?: string[]): Draft {
  const flows: NodeRedNode[] = [
    { id: "tab_a", type: "tab", label: "Heating" },
    {
      id: "n_fn",
      type: "function",
      z: "tab_a",
      name: "Calc",
      broker: "cfg_broker",
      func: "return msg;",
      wires: [["n_inst"]],
      credentials: { token: "SECRET-1" },
    },
    { id: "n_inst", type: "subflow:sf_util", z: "tab_a", name: "Utility", wires: [] },
    { id: "tab_b", type: "tab", label: "Hot water" },
    { id: "n_hw", type: "debug", z: "tab_b", name: "HW debug", wires: [] },
    { id: "sf_util", type: "subflow", name: "Utility" },
    {
      id: "n_sf_member",
      type: "function",
      z: "sf_util",
      name: "Helper",
      tls: "cfg_tls",
      func: "return msg;",
      wires: [],
    },
    {
      id: "cfg_broker",
      type: "mqtt-broker",
      name: "Broker",
      tls: "cfg_tls",
      credentials: { password: "SECRET-2" },
    },
    { id: "cfg_tls", type: "tls-config", name: "TLS", credentials: { key: "SECRET-3" } },
    { id: "cfg_unused", type: "tls-config", name: "Unused" },
  ];
  const draft: Draft = {
    draft_id: "draft-export",
    owner: { client: "tester", tier: "stage" },
    base_rev: "rev-1",
    created_at: new Date(0).toISOString(),
    expires_at: new Date(60_000).toISOString(),
    flows,
    seq: 0,
    ops: [],
    refs: {},
  };
  if (flowIds !== undefined) draft.flow_ids = flowIds;
  return draft;
}

describe("buildDraftExport", () => {
  it("exports the tab, its nodes, referenced subflow definition and referenced configs once", () => {
    const result = buildDraftExport(makeDraft(["tab_a"]), "tab_a");
    expect(result.draft_id).toBe("draft-export");
    expect(result.flow_ids).toEqual(["tab_a"]);
    const ids = result.flows.map((node) => node.id);
    expect(ids).toEqual(["sf_util", "tab_a", "n_fn", "n_inst", "n_sf_member", "cfg_broker", "cfg_tls"]);
    expect(result.count).toBe(ids.length);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("tab_b");
    expect(ids).not.toContain("n_hw");
    expect(ids).not.toContain("cfg_unused");
    expect(result.flows.find((node) => node.id === "n_fn")?.broker).toBe("cfg_broker");
    const serialized = JSON.stringify(result.flows);
    expect(serialized).not.toContain("credentials");
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain('"draft_id"');
    expect(serialized).not.toContain('"flow_ids"');
    expect(JSON.parse(JSON.stringify(result.flows))).toEqual(result.flows);
  });

  it("defaults to the draft's flow_ids scope when flow_id is omitted", () => {
    const scoped = buildDraftExport(makeDraft(["tab_b"]));
    const ids = scoped.flows.map((node) => node.id);
    expect(scoped.flow_ids).toEqual(["tab_b"]);
    expect(ids).toEqual(["tab_b", "n_hw"]);

    const all = buildDraftExport(makeDraft());
    const allIds = all.flows.map((node) => node.id);
    expect(all.flow_ids).toEqual(["sf_util", "tab_a", "tab_b"]);
    expect(allIds).toEqual(
      expect.arrayContaining(["tab_a", "n_fn", "tab_b", "n_hw", "sf_util", "n_sf_member"]),
    );
    expect(allIds.filter((id) => id === "cfg_broker")).toHaveLength(1);
    expect(allIds.filter((id) => id === "cfg_tls")).toHaveLength(1);
    expect(allIds).not.toContain("cfg_unused");
  });

  it("rejects flow_id outside scope and unknown flow_id", () => {
    expect(() => buildDraftExport(makeDraft(["tab_b"]), "tab_a")).toThrowError(McpError);
    try {
      buildDraftExport(makeDraft(["tab_b"]), "tab_a");
    } catch (error) {
      expect((error as McpError).code).toBe("ERR_SCHEMA_VALIDATION");
    }
    try {
      buildDraftExport(makeDraft(), "tab_missing");
    } catch (error) {
      expect((error as McpError).code).toBe("ERR_CONFIG_REF_MISSING");
    }
  });

  it("redacts URL credentials and sensitive fields in exported nodes", () => {
    const draft = makeDraft(["tab_a"]);
    draft.flows = draft.flows.map((node) =>
      node.id === "cfg_broker"
        ? {
            ...node,
            url: "https://svc:exportpass@broker.example.com?token=EXPORT-TOKEN",
            apiKey: "EXPORT-KEY",
            headers: { authorization: "Bearer EXPORT-AUTH", "x-ok": "keep" },
          }
        : node,
    );
    const result = buildDraftExport(draft, "tab_a");
    const serialized = JSON.stringify(result);
    for (const secret of ["exportpass", "EXPORT-TOKEN", "EXPORT-KEY", "EXPORT-AUTH"]) {
      expect(serialized).not.toContain(secret);
    }
    const broker = result.flows.find((node) => node.id === "cfg_broker") as Record<string, unknown>;
    expect(broker.url).toBe("https://[redacted]@broker.example.com?token=[redacted]");
    expect(broker.apiKey).toBe("[redacted]");
    expect(broker.headers).toEqual({ authorization: "[redacted]", "x-ok": "keep" });
  });
});
