import { describe, expect, it } from "vitest";
import { CONFIG_FLOW_ID, computeDraftDiff, credentialChangeDigest, deepEqual } from "../../src/diff/index.js";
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

  it("emits one summary line per node, names credential keys and never leaks credential values", () => {
    const diff = computeDraftDiff(baseFlows(), mutated(), "rev-1");
    const tabFlow = diff.flows.find((flow) => flow.flow_id === "tab_a");
    expect(tabFlow?.lines).toEqual([
      "+ n_new (debug) New",
      "~ n_fn (function) Calc: func, credentials.token",
      "~ tab_a (tab) Heating renamed: label",
      "- n_dbg (debug) Debug",
    ]);
    const fnChange = tabFlow?.modified.find((node) => node.id === "n_fn");
    expect(fnChange?.fields).toContainEqual({
      field: "credentials.token",
      before: "set",
      after: "unset",
    });
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain("TOP-SECRET");
    expect(serialized).not.toContain("PASS-SECRET");
    expect(serialized).toContain("credentials.password");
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

  it("reports credential value and key changes as key names only", () => {
    const draft = baseFlows().map((node) =>
      node.id === "cfg_broker"
        ? { ...node, credentials: { password: "ROTATED-SECRET", user: "NEW-USER" } }
        : node,
    );
    const diff = computeDraftDiff(baseFlows(), draft, "rev-1");
    expect(diff.totals).toEqual({ added: 0, modified: 1, removed: 0 });
    const configFlow = diff.flows.find((flow) => flow.flow_id === CONFIG_FLOW_ID);
    expect(configFlow?.lines).toEqual([
      "~ cfg_broker (mqtt-broker) Broker: credentials.password, credentials.user",
    ]);
    const broker = configFlow?.modified.find((node) => node.id === "cfg_broker");
    expect(broker?.fields).toEqual([
      { field: "credentials.password", before: "set", after: "set" },
      { field: "credentials.user", before: "unset", after: "set" },
    ]);
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain("ROTATED-SECRET");
    expect(serialized).not.toContain("NEW-USER");
    expect(serialized).not.toContain("PASS-SECRET");
  });

  it("credentialChangeDigest is stable and changes when only a credential value changes", () => {
    const withPassword = (password: string) =>
      baseFlows().map((node) => (node.id === "cfg_broker" ? { ...node, credentials: { password } } : node));
    const live = baseFlows();
    const first = credentialChangeDigest(live, withPassword("SECRET-A"));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(credentialChangeDigest(live, withPassword("SECRET-A"))).toBe(first);
    expect(credentialChangeDigest(live, withPassword("SECRET-B"))).not.toBe(first);
    expect(credentialChangeDigest(live, baseFlows())).toBe(credentialChangeDigest(live, baseFlows()));
    expect(first).not.toContain("SECRET-A");
  });
});

describe("computeDraftDiff redaction", () => {
  it("redacts URL credentials, query tokens and sensitive fields in diffs and added nodes", () => {
    const live = [
      { id: "tab_a", type: "tab", label: "Heating" },
      {
        id: "n_http",
        type: "http request",
        z: "tab_a",
        name: "Call",
        url: "https://u:oldpass@api.example.com/v1?token=OLD-TOKEN&page=1",
        password: "OLD-FIELD",
        wires: [],
      },
    ] as NodeRedNode[];
    const draft = [
      { id: "tab_a", type: "tab", label: "Heating" },
      {
        id: "n_http",
        type: "http request",
        z: "tab_a",
        name: "Call",
        url: "https://u:newpass@api.example.com/v2?token=NEW-TOKEN&page=2",
        password: "NEW-FIELD",
        wires: [],
      },
      {
        id: "n_new",
        type: "http request",
        z: "tab_a",
        name: "New",
        url: "https://svc:addpass@h/x?api_key=ADD-TOKEN",
        headers: { authorization: "Bearer ADD-AUTH", "x-ok": "keep" },
        wires: [],
      },
    ] as NodeRedNode[];
    const diff = computeDraftDiff(live, draft, "rev-1");
    const serialized = JSON.stringify(diff);
    for (const secret of [
      "oldpass",
      "newpass",
      "OLD-TOKEN",
      "NEW-TOKEN",
      "OLD-FIELD",
      "NEW-FIELD",
      "addpass",
      "ADD-TOKEN",
      "ADD-AUTH",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain("[redacted]");
    const modified = diff.flows
      .find((flow) => flow.flow_id === "tab_a")
      ?.modified.find((node) => node.id === "n_http");
    const urlChange = modified?.fields?.find((change) => change.field === "url");
    expect(urlChange?.after).toBe("https://[redacted]@api.example.com/v2?token=[redacted]&page=2");
    const added = diff.flows
      .find((flow) => flow.flow_id === "tab_a")
      ?.added.find((node) => node.id === "n_new");
    expect((added?.node as Record<string, unknown> | undefined)?.url).toBe(
      "https://[redacted]@h/x?api_key=[redacted]",
    );
    expect((added?.node as Record<string, unknown> | undefined)?.headers).toEqual({
      authorization: "[redacted]",
      "x-ok": "keep",
    });
  });

  it("redacts credentials inside code-body unified diffs", () => {
    const live = [
      { id: "tab_a", type: "tab", label: "Heating" },
      {
        id: "n_fn",
        type: "function",
        z: "tab_a",
        name: "Calc",
        func: 'const u = "https://u:fnpass@h/x?token=FN-OLD";\nreturn msg;',
        wires: [],
      },
    ] as NodeRedNode[];
    const draft = [
      { id: "tab_a", type: "tab", label: "Heating" },
      {
        id: "n_fn",
        type: "function",
        z: "tab_a",
        name: "Calc",
        func: 'const u = "https://u:fnpass2@h/x?token=FN-NEW";\nreturn msg;',
        wires: [],
      },
    ] as NodeRedNode[];
    const diff = computeDraftDiff(live, draft, "rev-1");
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain("fnpass");
    expect(serialized).not.toContain("FN-OLD");
    expect(serialized).not.toContain("FN-NEW");
    const fnChange = diff.flows.flatMap((flow) => flow.modified).find((node) => node.id === "n_fn")
      ?.fields?.[0];
    expect(fnChange?.diff).toContain("https://[redacted]@h/x?token=[redacted]");
  });
});
