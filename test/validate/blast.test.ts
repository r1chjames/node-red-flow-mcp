import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NodeRedNode } from "../../src/nodered/types.js";
import { computeBlastRadius } from "../../src/validate/blast.js";
import type { DraftInput, ValidateOptions } from "../../src/validate/types.js";

function makeDraft(
  flows: NodeRedNode[],
  touched: string[] = [],
  extra: Partial<ValidateOptions> = {},
): DraftInput {
  return {
    flows,
    ops: [{ seq: 1, tool: "draft_patch", at: "2024-01-01T00:00:00.000Z", touched }],
    ...extra,
  };
}

const tab = (id: string, label?: string, extra: Partial<NodeRedNode> = {}): NodeRedNode => ({
  id,
  type: "tab",
  ...(label !== undefined ? { label } : {}),
  ...extra,
});

let savedProtectedFlows: string | undefined;

beforeEach(() => {
  savedProtectedFlows = process.env.NODE_RED_PROTECTED_FLOWS;
  process.env.NODE_RED_PROTECTED_FLOWS = "none";
});

afterEach(() => {
  if (savedProtectedFlows === undefined) delete process.env.NODE_RED_PROTECTED_FLOWS;
  else process.env.NODE_RED_PROTECTED_FLOWS = savedProtectedFlows;
});

describe("computeBlastRadius", () => {
  it("reports nodes scope for a touched ordinary node", () => {
    const blast = computeBlastRadius(
      makeDraft([tab("t1", "Solar"), { id: "n1", type: "function", z: "t1", func: "return msg;" }], ["n1"]),
    );
    expect(blast.touched_node_ids).toEqual(["n1"]);
    expect(blast.touched_tab_ids).toEqual(["t1"]);
    expect(blast.touched_tab_labels).toEqual(["Solar"]);
    expect(blast.restart_scope).toBe("nodes");
    expect(blast.protected_flow).toBe(false);
  });

  it("defaults protected tabs to the #31 env allowlist", () => {
    const saved = process.env.NODE_RED_PROTECTED_FLOWS;
    try {
      process.env.NODE_RED_PROTECTED_FLOWS = "t1,Other";
      const blast = computeBlastRadius(
        makeDraft([tab("t1", "Solar"), { id: "n1", type: "function", z: "t1", func: "return msg;" }], ["n1"]),
      );
      expect(blast.protected_flow).toBe(true);
      expect(blast.protected_tabs).toEqual(["t1"]);
    } finally {
      if (saved === undefined) delete process.env.NODE_RED_PROTECTED_FLOWS;
      else process.env.NODE_RED_PROTECTED_FLOWS = saved;
    }
  });

  it("fails closed when the allowlist is unset or empty and honors explicit opt-out", () => {
    delete process.env.NODE_RED_PROTECTED_FLOWS;
    const unsetBlast = computeBlastRadius(
      makeDraft([tab("t1", "Solar"), { id: "n1", type: "function", z: "t1", func: "return msg;" }], ["n1"]),
    );
    expect(unsetBlast.protected_flow).toBe(true);
    expect(unsetBlast.protected_tabs).toEqual(["t1"]);

    process.env.NODE_RED_PROTECTED_FLOWS = "";
    const emptyBlast = computeBlastRadius(
      makeDraft([tab("t1", "Solar"), { id: "n1", type: "function", z: "t1", func: "return msg;" }], ["n1"]),
    );
    expect(emptyBlast.protected_flow).toBe(true);
    expect(emptyBlast.protected_tabs).toEqual(["t1"]);

    process.env.NODE_RED_PROTECTED_FLOWS = "none";
    const optOutBlast = computeBlastRadius(
      makeDraft([tab("t1", "Solar"), { id: "n1", type: "function", z: "t1", func: "return msg;" }], ["n1"]),
    );
    expect(optOutBlast.protected_flow).toBe(false);
  });

  it("reports flows scope for a touched tab", () => {
    const blast = computeBlastRadius(makeDraft([tab("t1", "Solar")], ["t1"]));
    expect(blast.touched_tab_ids).toEqual(["t1"]);
    expect(blast.restart_scope).toBe("flows");
  });

  it("reports full scope for a touched config node in draft or base flows", () => {
    const draft = makeDraft(
      [tab("t1"), { id: "cfg1", type: "mqtt-broker", credentials: { user: "u" } }],
      ["cfg1"],
    );
    const blast = computeBlastRadius(draft);
    expect(blast.restart_scope).toBe("full");

    const base: NodeRedNode[] = [
      tab("t1"),
      { id: "cfg1", type: "mqtt-broker", credentials: { user: "u" } },
      { id: "n1", type: "function", z: "t1", func: "return msg;" },
    ];
    const fromBase = computeBlastRadius(
      makeDraft([
        tab("t1"),
        { id: "cfg1", type: "mqtt-broker", credentials: { user: "u" } },
        { id: "n1", type: "function", z: "t1", func: "return msg;" },
      ]),
      { base_flows: base, touched: ["cfg1"] },
    );
    expect(fromBase.restart_scope).toBe("full");
  });

  it("reports flows scope when a touched node's parent z changed", () => {
    const base: NodeRedNode[] = [
      tab("t1"),
      tab("t2"),
      { id: "n1", type: "function", z: "t1", func: "return msg;" },
    ];
    const draft = makeDraft(
      [tab("t1"), tab("t2"), { id: "n1", type: "function", z: "t2", func: "return msg;" }],
      ["n1"],
    );
    const blast = computeBlastRadius(draft, { base_flows: base });
    expect(blast.restart_scope).toBe("flows");
    expect(blast.touched_tab_ids).toContain("t2");
  });

  it("lists subflow instance fan-out and protected fan-out tabs", () => {
    const draft = makeDraft(
      [
        tab("t1", "Solar"),
        tab("t2", "Hot Water"),
        { id: "sf1", type: "subflow", label: "Debounce" },
        { id: "inst1", type: "subflow:sf1", z: "t1" },
        { id: "inst2", type: "subflow:sf1", z: "t2" },
      ],
      ["sf1"],
    );
    const blast = computeBlastRadius(draft, { protectedFlows: { labels: ["Hot Water"] } });
    expect(blast.restart_scope).toBe("flows");
    expect(blast.subflow_fanout).toHaveLength(1);
    const fanout = blast.subflow_fanout[0];
    expect(fanout.subflow_id).toBe("sf1");
    expect(fanout.subflow_label).toBe("Debounce");
    expect(fanout.instances.map((i) => i.id).sort()).toEqual(["inst1", "inst2"]);
    expect(fanout.instances.find((i) => i.id === "inst2")?.tab_label).toBe("Hot Water");
    expect(fanout.tabs.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toContain("t2");
  });

  it("computes fan-out for the parent subflow def of a touched member", () => {
    const draft = makeDraft(
      [
        tab("t1", "Solar"),
        { id: "sf1", type: "subflow", label: "Debounce" },
        { id: "inner", type: "function", z: "sf1", func: "return msg;" },
        { id: "inst1", type: "subflow:sf1", z: "t1" },
      ],
      ["inner"],
    );
    const blast = computeBlastRadius(draft);
    expect(blast.restart_scope).toBe("flows");
    expect(blast.subflow_fanout.map((f) => f.subflow_id)).toEqual(["sf1"]);
    expect(blast.subflow_fanout[0].instances.map((i) => i.id)).toEqual(["inst1"]);
  });

  it("flags protected tabs via tab.protected, options.protectedFlows and the allowlist", () => {
    const flows: NodeRedNode[] = [
      tab("t1", "Solar"),
      tab("t2", "Heating circuit"),
      tab("t3", "Other", { protected: true }),
      { id: "n1", type: "function", z: "t1", func: "return msg;" },
      { id: "n2", type: "function", z: "t2", func: "return msg;" },
    ];
    const allowlist = computeBlastRadius(makeDraft(flows, ["n1", "n2", "t3"]), {
      protectedFlows: { labels: ["Heating circuit"] },
    });
    expect(allowlist.protected_flow).toBe(true);
    expect(allowlist.protected_tabs.sort()).toEqual(["t2", "t3"]);

    const byOption = computeBlastRadius(makeDraft([tab("t1", "Solar")], ["t1"]), {
      protectedFlows: { labels: ["Solar"] },
    });
    expect(byOption.protected_flow).toBe(true);
    expect(byOption.protected_tabs).toEqual(["t1"]);

    const iterable = computeBlastRadius(makeDraft([tab("t1", "Solar")], ["t1"]), {
      protectedFlows: new Set(["t1"]),
    });
    expect(iterable.protected_flow).toBe(true);
  });

  it("flags a removed protected tab from base_flows as protected", () => {
    const base: NodeRedNode[] = [tab("heat", "Heating")];
    const blast = computeBlastRadius(makeDraft([tab("t2", "Keep")]), {
      base_flows: base,
      protectedFlows: { labels: ["Heating"] },
    });
    expect(blast.touched_tab_ids).toEqual(["heat", "t2"]);
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toEqual(["heat"]);
  });

  it("keeps a tab protected when the draft renames or unflags its live protected definition", () => {
    const base: NodeRedNode[] = [tab("heat", "Heating"), tab("t2", "Keep")];
    const renamed = computeBlastRadius(makeDraft([tab("heat", "Solar"), tab("t2", "Keep")], ["heat"]), {
      base_flows: base,
      protectedFlows: { labels: ["Heating"] },
    });
    expect(renamed.protected_flow).toBe(true);
    expect(renamed.protected_tabs).toEqual(["heat"]);

    const unflagged = computeBlastRadius(
      makeDraft([tab("heat", "Solar", { protected: false }), tab("t2", "Keep")], ["heat"]),
      { base_flows: [tab("heat", "Solar", { protected: true }), tab("t2", "Keep")] },
    );
    expect(unflagged.protected_flow).toBe(true);
    expect(unflagged.protected_tabs).toEqual(["heat"]);
  });

  it("flags a touched protected subflow definition whose instances are on unprotected tabs", () => {
    const draft = makeDraft(
      [
        tab("t1", "Solar"),
        { id: "sf1", type: "subflow", label: "Debounce", protected: true },
        { id: "inst1", type: "subflow:sf1", z: "t1" },
      ],
      ["sf1"],
    );
    const blast = computeBlastRadius(draft);
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toContain("sf1");
  });

  it("keeps a removed protected subflow definition out of the deploy", () => {
    const blast = computeBlastRadius(makeDraft([tab("t1", "Solar")], ["sf1", "inst1"]), {
      base_flows: [
        tab("t1", "Solar"),
        { id: "sf1", type: "subflow", label: "Debounce", protected: true },
        { id: "inst1", type: "subflow:sf1", z: "t1" },
      ],
    });
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toEqual(["sf1"]);
  });

  it("reports a removed tab from base_flows in touched tabs with its base label", () => {
    const base: NodeRedNode[] = [tab("t1", "Old Tab"), tab("t2", "Keep")];
    const draft = makeDraft([tab("t2", "Keep")]);
    const blast = computeBlastRadius(draft, { base_flows: base });
    expect(blast.touched_node_ids).toEqual(["t1"]);
    expect(blast.touched_tab_ids).toEqual(["t1"]);
    expect(blast.touched_tab_labels).toEqual(["Old Tab"]);
    expect(blast.restart_scope).toBe("flows");
  });

  it("includes base_flows diff ids in touched_node_ids", () => {
    const base: NodeRedNode[] = [
      tab("t1"),
      { id: "n1", type: "function", z: "t1", func: "return msg;" },
      { id: "removed", type: "debug", z: "t1" },
    ];
    const draft = makeDraft([
      tab("t1"),
      { id: "n1", type: "function", z: "t1", func: "return msg;" },
      { id: "added", type: "debug", z: "t1" },
    ]);
    const blast = computeBlastRadius(draft, { base_flows: base });
    expect(blast.touched_node_ids).toEqual(["added", "removed"]);
  });

  it("marks a config node referenced from a protected tab as protected", () => {
    const blast = computeBlastRadius(
      makeDraft(
        [
          tab("t1", "Heating"),
          tab("t2", "Solar"),
          { id: "cfg1", type: "mqtt-broker" },
          { id: "n1", type: "mqtt in", z: "t1", broker: "cfg1" },
          { id: "n2", type: "mqtt in", z: "t2", broker: "cfg1" },
        ],
        ["cfg1"],
      ),
      { protectedFlows: { labels: ["Heating"] } },
    );
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toEqual(["t1"]);
    expect(blast.touched_tab_ids).toContain("t1");
  });

  it("leaves a config node referenced only from an unprotected tab unprotected", () => {
    const blast = computeBlastRadius(
      makeDraft(
        [
          tab("t1", "Heating"),
          tab("t2", "Solar"),
          { id: "cfg1", type: "mqtt-broker" },
          { id: "n2", type: "mqtt in", z: "t2", broker: "cfg1" },
        ],
        ["cfg1"],
      ),
      { protectedFlows: { labels: ["Heating"] } },
    );
    expect(blast.protected_flow).toBe(false);
    expect(blast.protected_tabs).toEqual([]);
  });

  it("keeps a removed config node referenced from a protected tab protected", () => {
    const base: NodeRedNode[] = [
      tab("t1", "Heating"),
      { id: "cfg1", type: "mqtt-broker" },
      { id: "n1", type: "mqtt in", z: "t1", broker: "cfg1" },
    ];
    const blast = computeBlastRadius(
      makeDraft([tab("t1", "Heating"), { id: "n1", type: "mqtt in", z: "t1", broker: "cfg1" }]),
      { base_flows: base, protectedFlows: { labels: ["Heating"] } },
    );
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toContain("t1");
  });

  it("follows transitive config-to-config references to protected tabs", () => {
    const blast = computeBlastRadius(
      makeDraft(
        [
          tab("t1", "Heating"),
          { id: "tls1", type: "tls-config" },
          { id: "cfg1", type: "mqtt-broker", tls: "tls1" },
          { id: "n1", type: "mqtt in", z: "t1", broker: "cfg1" },
        ],
        ["tls1"],
      ),
      { protectedFlows: { labels: ["Heating"] } },
    );
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toEqual(["t1"]);
  });

  it("follows config references from subflow members to protected tabs", () => {
    const blast = computeBlastRadius(
      makeDraft(
        [
          tab("t1", "Heating"),
          { id: "cfg1", type: "mqtt-broker" },
          { id: "sf1", type: "subflow" },
          { id: "inner", type: "mqtt in", z: "sf1", broker: "cfg1" },
          { id: "inst1", type: "subflow:sf1", z: "t1" },
        ],
        ["cfg1"],
      ),
      { protectedFlows: { labels: ["Heating"] } },
    );
    expect(blast.protected_flow).toBe(true);
    expect(blast.protected_tabs).toContain("t1");
  });
});
