import { describe, expect, it } from "vitest";
import { isConfigNode, isPlainRecord, isStructuralNode } from "../src/nodes.js";

describe("isConfigNode", () => {
  it("treats structural nodes and subflow instances as non-config", () => {
    for (const type of ["tab", "subflow", "group", "comment", "subflow:sf1"]) {
      expect(isConfigNode({ id: "x", type })).toBe(false);
    }
  });

  it("uses the palette schema when one is provided", () => {
    expect(isConfigNode({ id: "c1", type: "ui_base" }, { category: "config" })).toBe(true);
    expect(isConfigNode({ id: "c1", type: "mqtt-broker" })).toBe(true);
    expect(isConfigNode({ id: "n1", type: "function" }, { category: "function" })).toBe(false);
  });

  it("falls back to the no-flow-parent rule when no schema is available", () => {
    expect(isConfigNode({ id: "c1", type: "ui_base" })).toBe(true);
    expect(isConfigNode({ id: "c1", type: "tls-config", z: "" })).toBe(true);
    expect(isConfigNode({ id: "n1", type: "function", z: "tab1" })).toBe(false);
  });
});

describe("record and structural helpers", () => {
  it("recognises plain records only", () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord(Object.create(null))).toBe(true);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(new Map())).toBe(false);
  });

  it("recognises structural node types", () => {
    expect(isStructuralNode("tab")).toBe(true);
    expect(isStructuralNode("function")).toBe(false);
  });
});
