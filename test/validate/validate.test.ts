import { describe, expect, it } from "vitest";
import type { NodeRedNode } from "../../src/nodered/types.js";
import type { DraftInput, NodeSchemaLike, ValidateOptions } from "../../src/validate/types.js";
import { validateDraft } from "../../src/validate/validate.js";

function makeDraft(flows: NodeRedNode[], touched: string[] = []): DraftInput {
  return {
    flows,
    ops: [{ seq: 1, tool: "draft_patch", at: "2024-01-01T00:00:00.000Z", touched }],
  };
}

const broker: NodeSchemaLike = {
  type: "mqtt-broker",
  category: "config",
  defaults: {},
  credentials: ["user", "password"],
  inputs: 0,
  outputs: { dynamic: false, count: 0 },
};

const schemas: Record<string, NodeSchemaLike> = {
  "mqtt-broker": broker,
  "mqtt in": {
    type: "mqtt in",
    defaults: {
      topic: { value: "", type: "string", required: true },
      broker: { value: "", type: "config", config_type: "mqtt-broker", required: true },
    },
    credentials: ["user", "password"],
    inputs: 0,
    outputs: { dynamic: false, count: 1 },
  },
  "mqtt out": {
    type: "mqtt out",
    defaults: { broker: { value: "", type: "config", config_type: "mqtt-broker", required: true } },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 0 },
  },
  switch: {
    type: "switch",
    defaults: {},
    credentials: [],
    inputs: 1,
    outputs: { dynamic: true, min: 1 },
  },
  function: {
    type: "function",
    defaults: {
      func: { value: null, type: "expression", required: true },
      outputs: { value: 1, type: "number", required: false },
    },
    credentials: [],
    inputs: 1,
    outputs: { dynamic: true, min: 1 },
  },
  change: {
    type: "change",
    defaults: {},
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 1 },
  },
  inject: {
    type: "inject",
    defaults: {},
    credentials: [],
    inputs: 0,
    outputs: { dynamic: false, count: 1 },
  },
  debug: {
    type: "debug",
    defaults: {},
    credentials: [],
    inputs: 1,
    outputs: { dynamic: false, count: 0 },
  },
  catch: {
    type: "catch",
    defaults: {},
    credentials: [],
    inputs: 0,
    outputs: { dynamic: false, count: 1 },
  },
};

const tab = (id: string, label?: string): NodeRedNode => ({
  id,
  type: "tab",
  ...(label !== undefined ? { label } : {}),
});

function codes(result: { errors: { code: string }[] }): string[] {
  return result.errors.map((e) => e.code);
}

describe("validateDraft hard errors", () => {
  it("reports ERR_UNKNOWN_NODE_TYPE for non-built-in types when schemas are provided", () => {
    const result = validateDraft(makeDraft([tab("t1"), { id: "n1", type: "mystery", z: "t1" }]), { schemas });
    expect(codes(result)).toContain("ERR_UNKNOWN_NODE_TYPE");
    expect(result.ok).toBe(false);
  });

  it("accepts built-in types and valid subflow instances", () => {
    const result = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "sf1", type: "subflow" },
        { id: "n1", type: "subflow:sf1", z: "t1" },
        { id: "g1", type: "group", z: "t1" },
        { id: "c1", type: "comment", z: "t1" },
      ]),
      { schemas },
    );
    expect(codes(result)).not.toContain("ERR_UNKNOWN_NODE_TYPE");
    expect(codes(result)).not.toContain("ERR_SCHEMA_VALIDATION");
  });

  it("reports ERR_SCHEMA_VALIDATION for duplicate ids", () => {
    const result = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "n1", type: "function", z: "t1", func: "return msg;" },
        { id: "n1", type: "function", z: "t1", func: "return msg;" },
      ]),
      { schemas },
    );
    expect(codes(result)).toContain("ERR_SCHEMA_VALIDATION");
  });

  it("reports ERR_SCHEMA_VALIDATION for missing/invalid z and dangling subflow instance", () => {
    const missingZ = validateDraft(
      makeDraft([tab("t1"), { id: "n1", type: "function", func: "return msg;" }]),
      {
        schemas,
      },
    );
    expect(codes(missingZ)).toContain("ERR_SCHEMA_VALIDATION");

    const badZ = validateDraft(
      makeDraft([tab("t1"), { id: "n1", type: "function", z: "nope", func: "return msg;" }]),
      {
        schemas,
      },
    );
    expect(badZ.errors.some((e) => e.code === "ERR_SCHEMA_VALIDATION" && e.field === "z")).toBe(true);

    const badSubflow = validateDraft(makeDraft([tab("t1"), { id: "n1", type: "subflow:missing", z: "t1" }]), {
      schemas,
    });
    expect(codes(badSubflow)).toContain("ERR_SCHEMA_VALIDATION");
  });

  it("reports ERR_SCHEMA_VALIDATION for dangling and wrong-type wire targets", () => {
    const dangling = validateDraft(
      makeDraft([tab("t1"), { id: "a", type: "inject", z: "t1", wires: [["ghost"]] }]),
      { schemas },
    );
    expect(codes(dangling)).toContain("ERR_SCHEMA_VALIDATION");

    const toConfig = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "cfg1", type: "mqtt-broker", credentials: { user: "u" } },
        { id: "a", type: "inject", z: "t1", wires: [["cfg1"]] },
      ]),
      { schemas },
    );
    expect(codes(toConfig)).toContain("ERR_SCHEMA_VALIDATION");

    const toTab = validateDraft(
      makeDraft([tab("t1"), tab("t2"), { id: "a", type: "inject", z: "t1", wires: [["t2"]] }]),
      { schemas },
    );
    expect(codes(toTab)).toContain("ERR_SCHEMA_VALIDATION");
  });

  it("reports ERR_SCHEMA_VALIDATION for invalid switch regex and missing required schema field", () => {
    const regex = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "sw",
          type: "switch",
          z: "t1",
          rules: [{ t: "payload", vt: "str", r: "(" }],
        },
      ]),
      { schemas },
    );
    expect(regex.errors.some((e) => e.code === "ERR_SCHEMA_VALIDATION" && e.field === "rules[0].r")).toBe(
      true,
    );

    const required = validateDraft(makeDraft([tab("t1"), { id: "m1", type: "mqtt in", z: "t1" }]), {
      schemas,
    });
    expect(required.errors.some((e) => e.code === "ERR_SCHEMA_VALIDATION" && e.field === "topic")).toBe(true);

    const validRegex = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "sw", type: "switch", z: "t1", rules: [{ t: "regex", vt: "str", v: "^foo$" }] },
      ]),
      { schemas },
    );
    expect(validRegex.ok).toBe(true);
  });

  it("reports ERR_CROSS_TAB_WIRE for wires between different tab parents", () => {
    const result = validateDraft(
      makeDraft([
        tab("t1"),
        tab("t2"),
        { id: "a", type: "inject", z: "t1", wires: [["b"]] },
        { id: "b", type: "debug", z: "t2" },
      ]),
      { schemas },
    );
    expect(codes(result)).toContain("ERR_CROSS_TAB_WIRE");
  });

  it("reports ERR_WIRE_PORT_OOB against effective outputs", () => {
    const generic = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "a", type: "inject", z: "t1", wires: [["b"], ["b"]] },
        { id: "b", type: "debug", z: "t1" },
      ]),
      { schemas },
    );
    expect(codes(generic)).toContain("ERR_WIRE_PORT_OOB");

    const functionOob = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "f", type: "function", z: "t1", outputs: 1, func: "return msg;", wires: [[], ["d"]] },
        { id: "d", type: "debug", z: "t1" },
      ]),
      { schemas },
    );
    expect(codes(functionOob)).toContain("ERR_WIRE_PORT_OOB");
  });

  it("computes dynamic switch outputs with and without otherwise", () => {
    const withoutOtherwise = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "sw",
          type: "switch",
          z: "t1",
          otherwise: false,
          rules: [
            { t: "payload", vt: "str", v: "a" },
            { t: "payload", vt: "str", v: "b" },
          ],
          wires: [[], ["d"], ["d"]],
        },
        { id: "d", type: "debug", z: "t1" },
      ]),
      { schemas },
    );
    expect(codes(withoutOtherwise)).toContain("ERR_WIRE_PORT_OOB");

    const withOtherwise = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "sw",
          type: "switch",
          z: "t1",
          otherwise: "true",
          rules: [
            { t: "payload", vt: "str", v: "a" },
            { t: "payload", vt: "str", v: "b" },
          ],
          wires: [[], ["d"], ["d"]],
        },
        { id: "d", type: "debug", z: "t1" },
      ]),
      { schemas },
    );
    expect(codes(withOtherwise)).not.toContain("ERR_WIRE_PORT_OOB");
  });

  it("reports ERR_CONFIG_REF_MISSING from schema config defaults and the schema-less fallback", () => {
    const withSchema = validateDraft(
      makeDraft([tab("t1"), { id: "m1", type: "mqtt in", z: "t1", topic: "x", broker: "missing" }]),
      { schemas },
    );
    expect(codes(withSchema)).toContain("ERR_CONFIG_REF_MISSING");

    const wrongType = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "cfg", type: "tls-config", credentials: { pass: "secret" } },
        { id: "m1", type: "mqtt in", z: "t1", topic: "x", broker: "cfg" },
      ]),
      {
        schemas: {
          "mqtt in": schemas["mqtt in"],
          "tls-config": {
            type: "tls-config",
            category: "config",
            defaults: {},
            credentials: ["pass"],
            inputs: 0,
            outputs: { dynamic: false, count: 0 },
          },
        },
      },
    );
    expect(
      wrongType.errors.some(
        (e) => e.code === "ERR_CONFIG_REF_MISSING" && e.field === "broker" && e.config_type === "mqtt-broker",
      ),
    ).toBe(true);

    const fallback = validateDraft(
      makeDraft([tab("t1"), { id: "m1", type: "mqtt in", z: "t1", topic: "x", broker: "nope" }]),
      {},
    );
    expect(codes(fallback)).toContain("ERR_CONFIG_REF_MISSING");

    const configNodeHost = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "cfg", type: "mqtt-broker", broker: "localhost", credentials: { user: "u" } },
      ]),
      {},
    );
    expect(codes(configNodeHost)).not.toContain("ERR_CONFIG_REF_MISSING");

    const configNodeTls = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "cfg", type: "mqtt-broker", broker: "localhost", tls: "ghost", credentials: { user: "u" } },
      ]),
      {},
    );
    expect(codes(configNodeTls)).toContain("ERR_CONFIG_REF_MISSING");
  });

  it("reports ERR_CREDENTIAL_RISK for empty/blank credentials and delete+recreate", () => {
    const empty = validateDraft(
      makeDraft([tab("t1"), { id: "cfg1", type: "mqtt-broker", credentials: {} }]),
      { schemas },
    );
    expect(codes(empty)).toContain("ERR_CREDENTIAL_RISK");

    const nested = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "cfg1", type: "mqtt-broker", credentials: { auth: { user: "ok", password: "" } } },
      ]),
      { schemas },
    );
    expect(codes(nested)).toContain("ERR_CREDENTIAL_RISK");

    const nullCreds = validateDraft(
      makeDraft([tab("t1"), { id: "cfg1", type: "mqtt-broker", credentials: null }]),
      { schemas },
    );
    expect(codes(nullCreds)).toContain("ERR_CREDENTIAL_RISK");

    const baseFlows: NodeRedNode[] = [
      tab("t1"),
      { id: "old-broker", type: "mqtt-broker", credentials: { user: "u", password: "p" } },
    ];
    const recreate = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "new-broker", type: "mqtt-broker", credentials: { user: "u", password: "p" } },
      ]),
      { schemas, base_flows: baseFlows },
    );
    expect(
      recreate.errors.some((e) => e.code === "ERR_CREDENTIAL_RISK" && e.node_ids?.includes("old-broker")),
    ).toBe(true);

    const inPlace = validateDraft(makeDraft([tab("t1"), { id: "old-broker", type: "mqtt-broker" }]), {
      schemas,
      base_flows: baseFlows,
    });
    expect(codes(inPlace)).not.toContain("ERR_CREDENTIAL_RISK");
  });

  it("requires new tabs to deploy disabled only when base flows are supplied", () => {
    const baseFlows: NodeRedNode[] = [tab("t1"), tab("t2")];
    const enabled = validateDraft(makeDraft([...baseFlows, tab("t3")]), {
      schemas,
      base_flows: baseFlows,
    });
    expect(enabled.ok).toBe(false);
    expect(enabled.errors).toContainEqual(
      expect.objectContaining({
        code: "ERR_SCHEMA_VALIDATION",
        node_id: "t3",
        field: "d",
      }),
    );

    const disabled = validateDraft(makeDraft([...baseFlows, { ...tab("t3"), d: true }]), {
      schemas,
      base_flows: baseFlows,
    });
    expect(disabled.ok).toBe(true);

    const withoutBase = validateDraft(makeDraft([tab("t1"), tab("t2"), tab("t3")]), { schemas });
    expect(withoutBase.ok).toBe(true);
  });

  it("reports ERR_JS_SYNTAX with line and column for function scripts", () => {
    const result = validateDraft(
      makeDraft([tab("t1"), { id: "f", type: "function", z: "t1", func: "var x = 1;\nreturn (;" }]),
      { schemas },
    );
    const err = result.errors.find((e) => e.code === "ERR_JS_SYNTAX");
    expect(err).toBeDefined();
    expect(err?.field).toBe("func");
    expect(typeof err?.line).toBe("number");
    expect(typeof err?.column).toBe("number");

    const initBad = validateDraft(
      makeDraft([tab("t1"), { id: "f", type: "function", z: "t1", func: "return msg;", initialize: "if (" }]),
      { schemas },
    );
    expect(initBad.errors.some((e) => e.code === "ERR_JS_SYNTAX" && e.field === "initialize")).toBe(true);
  });

  it("reports ERR_JSONATA_SYNTAX for change and switch rules", () => {
    const change = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "ch",
          type: "change",
          z: "t1",
          rules: [{ t: "set", fromt: "jsonata", from: "payload.(", tot: "str", to: "x" }],
        },
      ]),
      { schemas },
    );
    expect(codes(change)).toContain("ERR_JSONATA_SYNTAX");

    const sw = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "sw",
          type: "switch",
          z: "t1",
          rules: [{ t: "eq", vt: "jsonata_exp", v: "payload +" }],
        },
      ]),
      { schemas },
    );
    expect(codes(sw)).toContain("ERR_JSONATA_SYNTAX");

    const sw2 = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "sw",
          type: "switch",
          z: "t1",
          rules: [{ t: "jsonata_exp", v: "payload >" }],
        },
      ]),
      { schemas },
    );
    expect(codes(sw2)).toContain("ERR_JSONATA_SYNTAX");

    const valid = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "ch",
          type: "change",
          z: "t1",
          rules: [{ t: "set", fromt: "jsonata", from: "payload.temperature", tot: "str", to: "x" }],
        },
      ]),
      { schemas },
    );
    expect(codes(valid)).not.toContain("ERR_JSONATA_SYNTAX");

    const validSwitch = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "sw",
          type: "switch",
          z: "t1",
          rules: [{ t: "eq", vt: "jsonata_exp", v: "payload > 5" }],
        },
      ]),
      { schemas },
    );
    expect(codes(validSwitch)).not.toContain("ERR_JSONATA_SYNTAX");
  });

  it("rejects the redaction placeholder anywhere in a node", () => {
    const result = validateDraft(
      makeDraft([
        tab("t1"),
        {
          id: "n1",
          type: "change",
          z: "t1",
          wires: [[]],
          url: "https://api.example.com/x?token=[redacted]",
          headers: { authorization: "[redacted]" },
        },
      ]),
      { schemas },
    );
    expect(result.ok).toBe(false);
    const placeholderError = result.errors.find((e) => e.field === "url");
    expect(placeholderError).toMatchObject({ code: "ERR_SCHEMA_VALIDATION", node_id: "n1" });
    expect(placeholderError?.message).toContain("[redacted]");
  });

  it("demotes a pre-existing placeholder on an untouched live node to a warning", () => {
    const live = [
      tab("t1"),
      { id: "n1", type: "change", z: "t1", wires: [[]], url: "https://h?token=[redacted]" },
    ];
    const result = validateDraft(makeDraft(live), { schemas, base_flows: live });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "pre_existing_error", node_id: "n1" })]),
    );
  });
});

describe("validateDraft warnings", () => {
  it("warns unreachable_node per tab scope but skips subflow definitions and sinks", () => {
    const result = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "inject1", type: "inject", z: "t1", wires: [["d1"]] },
        { id: "d1", type: "debug", z: "t1" },
        { id: "orphan", type: "function", z: "t1", func: "return msg;" },
        { id: "d2", type: "debug", z: "t1" },
        { id: "orphanDebug", type: "debug", z: "t1" },
        { id: "sf1", type: "subflow" },
        { id: "inner", type: "function", z: "sf1", func: "return msg;" },
      ]),
      { schemas },
    );
    expect(result.warnings.some((w) => w.code === "unreachable_node" && w.node_id === "orphan")).toBe(true);
    expect(result.warnings.some((w) => w.node_id === "orphanDebug" || w.node_id === "d2")).toBe(false);
    expect(result.warnings.some((w) => w.node_id === "inner")).toBe(false);
  });

  it("warns function_missing_return when no return or send exists", () => {
    const missing = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "src", type: "inject", z: "t1", wires: [["f"]] },
        { id: "f", type: "function", z: "t1", func: "msg.payload = 1;" },
      ]),
      { schemas },
    );
    expect(missing.warnings.some((w) => w.code === "function_missing_return" && w.node_id === "f")).toBe(
      true,
    );

    const hasSend = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "src", type: "inject", z: "t1", wires: [["f"]] },
        { id: "f", type: "function", z: "t1", func: "node.send(msg);" },
      ]),
      { schemas },
    );
    expect(hasSend.warnings.some((w) => w.code === "function_missing_return")).toBe(false);
  });

  it("warns context_store_unqualified only when multiple context stores are configured", () => {
    const flows: NodeRedNode[] = [
      tab("t1"),
      { id: "src", type: "inject", z: "t1", wires: [["f"]] },
      { id: "f", type: "function", z: "t1", func: "global.set('x', 1); return msg;" },
    ];
    const opts: ValidateOptions = {
      schemas,
      context_stores: { global: ["memory", "file"] },
    };
    const multiple = validateDraft(makeDraft(flows), opts);
    expect(multiple.warnings.some((w) => w.code === "context_store_unqualified" && w.node_id === "f")).toBe(
      true,
    );

    const single = validateDraft(makeDraft(flows), { schemas, context_stores: { global: ["memory"] } });
    expect(single.warnings.some((w) => w.code === "context_store_unqualified")).toBe(false);

    const qualified = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "src", type: "inject", z: "t1", wires: [["f"]] },
        { id: "f", type: "function", z: "t1", func: "global.set('x', 1, 'file'); return msg;" },
      ]),
      opts,
    );
    expect(qualified.warnings.some((w) => w.code === "context_store_unqualified")).toBe(false);
  });

  it("warns hardware_tab_missing_catch when hardware nodes have no catch node", () => {
    const flows: NodeRedNode[] = [
      tab("t1"),
      { id: "cfg", type: "mqtt-broker", credentials: { user: "u" } },
      { id: "m1", type: "mqtt in", z: "t1", topic: "x", broker: "cfg", wires: [["m2"]] },
      { id: "m2", type: "mqtt out", z: "t1", broker: "cfg" },
    ];
    const missing = validateDraft(makeDraft(flows), { schemas });
    expect(missing.warnings.some((w) => w.code === "hardware_tab_missing_catch" && w.tab_id === "t1")).toBe(
      true,
    );

    const withCatch = validateDraft(makeDraft([...flows, { id: "c", type: "catch", z: "t1" }]), { schemas });
    expect(withCatch.warnings.some((w) => w.code === "hardware_tab_missing_catch")).toBe(false);
  });

  it("warns overlapping_coords for overlapping non-group nodes on the same tab", () => {
    const overlap = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "a", type: "function", z: "t1", x: 100, y: 100, func: "return msg;" },
        { id: "b", type: "function", z: "t1", x: 150, y: 120, func: "return msg;" },
        { id: "g", type: "group", z: "t1", x: 100, y: 100 },
      ]),
      { schemas },
    );
    const warn = overlap.warnings.find((w) => w.code === "overlapping_coords");
    expect(warn).toBeDefined();
    expect(warn?.node_ids?.sort()).toEqual(["a", "b"]);

    const apart = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "a", type: "function", z: "t1", x: 100, y: 100, func: "return msg;" },
        { id: "b", type: "function", z: "t1", x: 400, y: 100, func: "return msg;" },
      ]),
      { schemas },
    );
    expect(apart.warnings.some((w) => w.code === "overlapping_coords")).toBe(false);
  });

  it("warns duplicate_mqtt_subscription for identical broker+topic mqtt in nodes", () => {
    const result = validateDraft(
      makeDraft([
        tab("t1"),
        { id: "cfg", type: "mqtt-broker", credentials: { user: "u" } },
        { id: "m1", type: "mqtt in", z: "t1", topic: "home/temp", broker: "cfg", wires: [["d1"]] },
        { id: "m2", type: "mqtt in", z: "t1", topic: "home/temp", broker: "cfg", wires: [["d1"]] },
        { id: "d1", type: "debug", z: "t1" },
      ]),
      { schemas },
    );
    const warn = result.warnings.find((w) => w.code === "duplicate_mqtt_subscription");
    expect(warn).toBeDefined();
    expect(warn?.node_ids?.sort()).toEqual(["m1", "m2"]);
  });
});

describe("pre-existing errors on untouched live nodes", () => {
  const baseFlows: NodeRedNode[] = [tab("t1"), { id: "f1", type: "function", z: "t1", wires: [[]] }];

  it("demotes an error on an untouched live node to a warning", () => {
    const result = validateDraft(makeDraft(baseFlows), { schemas, base_flows: baseFlows });
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "pre_existing_error",
          node_id: "f1",
          original_code: "ERR_SCHEMA_VALIDATION",
        }),
      ]),
    );
  });

  it("keeps the error when the draft changes that node", () => {
    const changed = baseFlows.map((node) => (node.id === "f1" ? { ...node, name: "Renamed" } : node));
    const result = validateDraft(makeDraft(changed), { schemas, base_flows: baseFlows });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.node_id === "f1" && e.message.includes("func"))).toBe(true);
  });

  it("keeps the error when no live base is supplied", () => {
    const result = validateDraft(makeDraft(baseFlows), { schemas });
    expect(result.ok).toBe(false);
  });

  it("keeps an error the draft causes on an untouched node", () => {
    const base: NodeRedNode[] = [
      tab("t1"),
      { id: "n1", type: "inject", z: "t1", wires: [["d1"]] },
      { id: "d1", type: "debug", z: "t1", wires: [[]] },
    ];
    const draftFlows = base.filter((node) => node.id !== "d1");
    const result = validateDraft(makeDraft(draftFlows), { schemas, base_flows: base });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.node_id === "n1" && e.message.includes("Wire target 'd1'"))).toBe(
      true,
    );
  });
});

// Link nodes as Node-RED 5.0.10 declares them: `[]` marks a list of node ids.
describe("link node references", () => {
  const link = (config_type: string): NodeSchemaLike => ({
    defaults: { links: { value: [], type: "config", config_type } },
    outputs: { dynamic: false, count: 1 },
  });
  const linkSchemas = { "link in": link("link out[]"), "link out": link("link in[]"), debug: {} };
  const flows = (links: string[]): NodeRedNode[] => [
    tab("t1"),
    tab("t2"),
    { id: "out", type: "link out", z: "t1", links },
    { id: "in", type: "link in", z: "t2", links: ["out"], wires: [["d"]] },
    { id: "d", type: "debug", z: "t2" },
  ];

  it("accepts a valid link pair", () => {
    expect(validateDraft(makeDraft(flows(["in"])), { schemas: linkSchemas }).errors).toEqual([]);
  });

  it.each([
    ["missing", "nope"],
    ["wrong-type", "d"],
  ])("rejects a link to a %s node", (_name, target) => {
    const { errors } = validateDraft(makeDraft(flows(["in", target])), { schemas: linkSchemas });
    expect(errors).toMatchObject([
      { code: "ERR_CONFIG_REF_MISSING", node_id: "out", field: "links", config_type: "link in" },
    ]);
  });
});
