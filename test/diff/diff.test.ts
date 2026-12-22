import { describe, expect, it } from "vitest";
import { computeDraftDiff, deepEqual } from "../../src/diff/index.js";
import { unifiedDiff } from "../../src/diff/unified.js";
import type { NodeRedNode } from "../../src/nodered/types.js";

function baseFlows(): NodeRedNode[] {
  return [
    { id: "tab_a", type: "tab", label: "Heating", info: "" },
    {
      id: "n_fn",
      type: "function",
      z: "tab_a",
      name: "Calc",
      func: "const x = 1;\nconst y = 2;\nreturn msg;",
      outputs: 1,
      wires: [["n_dbg"]],
      credentials: { token: "TOP-SECRET" },
    },
    { id: "n_dbg", type: "debug", z: "tab_a", name: "Debug", wires: [] },
    { id: "n_old", type: "inject", z: "tab_a", name: "Old", wires: [] },
    { id: "cfg_broker", type: "mqtt-broker", name: "Broker", credentials: { password: "PASS-SECRET" } },
  ];
}

describe("unified diff", () => {
  it("renders a unified diff with context and hunk headers", () => {
    const before = "line1\nline2\nline3\nline4\nline5";
    const after = "line1\nline2 changed\nline3\nline4\nline5";
    const diff = unifiedDiff(before, after, { fromLabel: "a.txt", toLabel: "b.txt" });
    expect(diff.split("\n")[0]).toBe("--- a.txt");
    expect(diff.split("\n")[1]).toBe("+++ b.txt");
    expect(diff).toContain("@@ -1,5 +1,5 @@");
    expect(diff).toContain("-line2");
    expect(diff).toContain("+line2 changed");
    expect(diff).toContain(" line3");
    expect(unifiedDiff(before, before)).toBe("");
  });

  it("splits distant changes into separate hunks", () => {
    const before = Array.from({ length: 12 }, (_, i) => `line${i}`).join("\n");
    const afterLines = before.split("\n");
    afterLines[0] = "changed0";
    afterLines[11] = "changed11";
    const diff = unifiedDiff(before, afterLines.join("\n"));
    expect(diff.match(/^@@ /gm)).toHaveLength(2);
  });
});

describe("computeDraftDiff", () => {
  function mutated(): NodeRedNode[] {
    const flows = baseFlows().map((node) => ({ ...node }));
    const tab = flows.find((node) => node.id === "tab_a");
    if (tab) tab.label = "Heating renamed";
    const fn = flows.find((node) => node.id === "n_fn");
    if (fn) {
      fn.func = "const x = 1;\nconst y = 3;\nreturn msg;";
      delete fn.credentials;
    }
    const broker = flows.find((node) => node.id === "cfg_broker");
    if (broker) {
      broker.name = "Broker 2";
      delete broker.credentials;
    }
    return [
      ...flows.filter((node) => node.id !== "n_dbg"),
      { id: "n_new", type: "debug", z: "tab_a", name: "New", wires: [] },
    ];
  }

  it("reports added, modified and removed nodes per flow with field-level changes", () => {
    const diff = computeDraftDiff(baseFlows(), mutated(), "rev-1");
    expect(diff.base_rev).toBe("rev-1");
    expect(diff.changed).toBe(true);
    expect(diff.totals).toEqual({ added: 1, modified: 3, removed: 1 });

    const tabFlow = diff.flows.find((flow) => flow.flow_id === "tab_a");
    expect(tabFlow).toBeDefined();
    expect(tabFlow?.added.map((node) => node.id)).toEqual(["n_new"]);
    expect(tabFlow?.removed.map((node) => node.id)).toEqual(["n_dbg"]);
    expect(tabFlow?.modified.map((node) => node.id)).toEqual(["n_fn", "tab_a"]);

    const fnChange = tabFlow?.modified.find((node) => node.id === "n_fn");
    const funcChange = fnChange?.fields?.find((field) => field.field === "func");
    expect(funcChange?.diff).toContain("--- n_fn.func (live)");
    expect(funcChange?.diff).toContain("+++ n_fn.func (draft)");
    expect(funcChange?.diff).toContain("-const y = 2;");
    expect(funcChange?.diff).toContain("+const y = 3;");
    expect(funcChange?.diff).toContain(" const x = 1;");
    expect(funcChange?.before).toBe("const x = 1;\nconst y = 2;\nreturn msg;");

    const tabChange = tabFlow?.modified.find((node) => node.id === "tab_a");
    expect(tabChange?.fields).toMatchObject([
      { field: "label", before: "Heating", after: "Heating renamed" },
    ]);

    const configFlow = diff.flows[diff.flows.length - 1];
    expect(configFlow.flow_id).toBe("__config__");
    expect(configFlow.label).toBe("Global config");
    expect(configFlow.modified.map((node) => node.id)).toEqual(["cfg_broker"]);
  });

  it("emits one summary line per node and never leaks credential values", () => {
    const diff = computeDraftDiff(baseFlows(), mutated(), "rev-1");
    const tabFlow = diff.flows.find((flow) => flow.flow_id === "tab_a");
    expect(tabFlow?.lines).toEqual([
      "+ n_new (debug) New",
      "~ n_fn (function) Calc: func",
      "~ tab_a (tab) Heating renamed: label",
      "- n_dbg (debug) Debug",
    ]);
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain("TOP-SECRET");
    expect(serialized).not.toContain("PASS-SECRET");
    expect(serialized).not.toContain("credentials");
  });

  it("is deterministic and handles unchanged flows", () => {
    const flows = baseFlows();
    const first = computeDraftDiff(flows, flows, "rev-1");
    expect(first.changed).toBe(false);
    expect(first.flows).toEqual([]);
    expect(first.totals).toEqual({ added: 0, modified: 0, removed: 0 });
    expect(deepEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 2 })).toBe(false);
  });
});
