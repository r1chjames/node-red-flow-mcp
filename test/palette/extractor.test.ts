import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { NodeSetInfo } from "../../src/nodered/types.js";
import { extractPalette, helpSummary, type NodeSchema } from "../../src/palette/extractor.js";

const html = readFileSync(new URL("../fixtures/palette/nodes.html", import.meta.url), "utf8");
const fallbackHtml = readFileSync(new URL("../fixtures/palette/fallback.html", import.meta.url), "utf8");
const nodeSets = JSON.parse(
  readFileSync(new URL("../fixtures/palette/nodes-list.json", import.meta.url), "utf8"),
) as NodeSetInfo[];

function byType(schemas: NodeSchema[], type: string): NodeSchema {
  const schema = schemas.find((candidate) => candidate.type === type);
  if (!schema) throw new Error(`missing schema ${type}`);
  return schema;
}

describe("extractPalette", () => {
  const schemas = extractPalette(html, nodeSets);

  it("extracts every registerType block sorted by type with module from the JSON module list", () => {
    expect(schemas.map((schema) => schema.type)).toEqual([
      "acme-config",
      "acme-sensor",
      "function",
      "inject",
      "mqtt in",
      "mqtt-broker",
      "switch",
    ]);
    expect(byType(schemas, "inject").module).toBe("node-red");
    expect(byType(schemas, "mqtt in").module).toBe("node-red");
    expect(byType(schemas, "acme-config").module).toBe("node-red-contrib-acme");
    expect(byType(schemas, "acme-sensor").module).toBe("node-red-contrib-acme");
  });

  it("extracts defaults with inferred types and required flags", () => {
    const inject = byType(schemas, "inject");
    expect(inject.category).toBe("common");
    expect(inject.inputs).toBe(0);
    expect(inject.outputs).toEqual({ dynamic: false, count: 1 });
    expect(inject.defaults.name).toEqual({ value: "", type: "string", required: false });
    expect(inject.defaults.once).toEqual({ value: false, type: "boolean", required: false });
    expect(inject.defaults.onceDelay).toEqual({ value: 0.1, type: "number", required: false });
    expect(inject.defaults.props).toEqual({
      value: [{ p: "payload" }, { p: "topic", vt: "str" }],
      type: "array",
      required: false,
    });
    expect(inject.credentials).toEqual([]);

    const broker = byType(schemas, "mqtt-broker");
    expect(broker.credentials).toEqual(["password", "user"]);
    expect(broker.category).toBe("config");
    expect(broker.defaults.broker).toEqual({ value: "", type: "string", required: true });
    expect(broker.defaults.tls).toEqual({
      value: null,
      type: "config",
      config_type: "tls-config",
      required: false,
    });
    expect(broker.defaults.birthMsg).toEqual({ value: {}, type: "object", required: false });
    expect(broker.inputs).toBe(0);
    expect(broker.outputs).toEqual({ dynamic: false, count: 0 });

    const sensor = byType(schemas, "acme-sensor");
    expect(sensor.defaults.endpoint).toEqual({
      value: "https://api.acme.example/v1",
      type: "string",
      required: true,
    });
    expect(sensor.defaults.options).toEqual({
      value: { unit: "celsius", retries: 3 },
      type: "object",
      required: false,
    });
    expect(sensor.inputs).toBe(1);
    expect(sensor.outputs).toEqual({ dynamic: false, count: 2 });
  });

  it("flags runtime-computed defaults as expressions instead of guessing values", () => {
    const fn = byType(schemas, "function");
    expect(fn.category).toBe("function");
    expect(fn.defaults.timeout).toEqual({ value: null, type: "expression", required: false });
    expect(fn.defaults.noerr).toEqual({ value: 0, type: "number", required: true });
    expect(fn.defaults.libs).toEqual({ value: [], type: "array", required: false });
    expect(fn.defaults.func).toEqual({ value: "\nreturn msg;", type: "string", required: false });
    expect(fn.inputs).toBe(1);
    expect(fn.outputs).toEqual({ dynamic: true, min: 1 });
    expect(fn.defaults.outputs).toEqual({ value: 1, type: "number", required: false });
  });

  it("reports dynamic outputs for switch via the defaults.outputs convention", () => {
    const sw = byType(schemas, "switch");
    expect(sw.inputs).toBe(1);
    expect(sw.outputs).toEqual({ dynamic: true, min: 1 });
    expect(sw.defaults.property).toMatchObject({ value: "payload", type: "string", required: true });
    expect(sw.defaults.rules.value).toEqual([{ t: "eq", v: "", vt: "str" }]);
    expect(sw.defaults.checkall).toMatchObject({ value: "true", type: "string", required: true });
    expect(sw.defaults.repair).toMatchObject({ value: false, type: "boolean", required: false });
  });

  it("reports config-node references with their target type", () => {
    const mqttIn = byType(schemas, "mqtt in");
    expect(mqttIn.defaults.broker).toEqual({
      value: null,
      type: "config",
      config_type: "mqtt-broker",
      required: true,
    });
    expect(mqttIn.defaults.datatype).toEqual({ value: "auto-detect", type: "string", required: true });
    expect(mqttIn.inputs).toBe(0);
    expect(mqttIn.outputs).toEqual({ dynamic: false, count: 1 });
  });

  it("extracts credential key names only", () => {
    const config = byType(schemas, "acme-config");
    expect(config.credentials).toEqual(["apiKey"]);
    for (const schema of schemas) {
      for (const key of schema.credentials) expect(typeof key).toBe("string");
    }
  });

  it("extracts the first help paragraph stripped of HTML and entities", () => {
    const inject = byType(schemas, "inject");
    expect(inject.help_summary).toBe(
      "Injects a message into a flow either manually or at regular intervals. The message payload can be a variety of types, including strings, JavaScript objects or the current time.",
    );
    expect(inject.help_summary).not.toContain("second paragraph");

    const fn = byType(schemas, "function");
    expect(fn.help_summary).toBe(
      "A JavaScript function to run against the messages being received by the node.",
    );
    const sensor = byType(schemas, "acme-sensor");
    expect(sensor.help_summary).toBe("Reads temperature & humidity from an ACME sensor over HTTPS.");
    // No help block for mqtt in in the fixture: the field stays absent.
    expect(byType(schemas, "mqtt in").help_summary).toBeUndefined();
  });

  it("survives an out-of-range HTML entity in a data-help-name block", () => {
    const page = `
<!-- --- [red-module:node-red/99-bad.html] --- -->
<script type="text/javascript">
RED.nodes.registerType('bad-help',{category:'common',defaults:{name:{value:""}},inputs:0,outputs:1});
</script>
<script type="text/html" data-help-name="bad-help">
<p>Reports &#99999999; and &#x110000; safely.</p>
<p>Second paragraph.</p>
</script>`;
    const schemas = extractPalette(page);
    expect(schemas).toHaveLength(1);
    const schema = byType(schemas, "bad-help");
    expect(schema.module).toBe("node-red");
    expect(schema.outputs).toEqual({ dynamic: false, count: 1 });
    expect(schema.help_summary).toBe("Reports &#99999999; and &#x110000; safely.");
  });

  it("falls back to regex extraction when acorn cannot parse a script block", () => {
    const legacy = byType(extractPalette(fallbackHtml), "legacy");
    expect(legacy.module).toBe("node-red-contrib-legacy");
    expect(legacy.category).toBe("legacy");
    expect(legacy.defaults.endpoint).toEqual({
      value: "http://example.invalid/api",
      type: "string",
      required: true,
    });
    expect(legacy.defaults.broker).toEqual({
      value: null,
      type: "config",
      config_type: "mqtt-broker",
      required: true,
    });
    expect(legacy.credentials).toEqual(["token"]);
    expect(legacy.inputs).toBe(1);
    expect(legacy.outputs).toEqual({ dynamic: false, count: 1 });
  });
});

describe("registerType with an identifier definition", () => {
  const DEF = `{category:"home_assistant",inputs:1,outputs:1,defaults:{server:{value:"",type:"server",required:!0},debug:{value:!1}},credentials:{token:{type:"password"}}}`;
  const page = (script: string): string => `<script type="text/javascript">${script}</script>`;
  const types = (script: string): string[] => extractPalette(page(script)).map((schema) => schema.type);

  it("follows a minified alias chain and reads !0 / !1 as booleans", () => {
    const [schema] = extractPalette(
      page(`(()=>{var Sf=${DEF},hp=Sf;var w={hp:1};w.hp;RED.nodes.registerType("api-call-service",hp)})();`),
    );
    expect(schema).toEqual({
      type: "api-call-service",
      category: "home_assistant",
      defaults: {
        server: { value: "", type: "config", config_type: "server", required: true },
        debug: { value: false, type: "boolean", required: false },
      },
      credentials: ["token"],
      inputs: 1,
      outputs: { dynamic: false, count: 1 },
    });
  });

  it.each([
    ["mutated member", `var d=${DEF};d.inputs=0;RED.nodes.registerType("x",d)`],
    ["mutated through its first name", `var a=${DEF},d=a;delete a.defaults;RED.nodes.registerType("x",d)`],
    ["passed to a function", `var d=${DEF};Object.assign(d,extra);RED.nodes.registerType("x",d)`],
    ["captured by shorthand", `var d=${DEF};mutate({d});RED.nodes.registerType("x",d)`],
    ["reassigned", `var d=${DEF};d=other;RED.nodes.registerType("x",d)`],
    ["declared twice", `var d=${DEF};var d=${DEF};RED.nodes.registerType("x",d)`],
    ["shadowed by a parameter", `var d=${DEF};(function(d){RED.nodes.registerType("x",d)})(other)`],
    ["out of scope", `{let d=${DEF}}RED.nodes.registerType("x",d)`],
    ["self-referential", `var d=d;RED.nodes.registerType("x",d)`],
    ["circular", `var a=d,d=a;RED.nodes.registerType("x",d)`],
    ["undeclared", `RED.nodes.registerType("x",d)`],
    ["computed", `var d=make();RED.nodes.registerType("x",d)`],
    [
      "definition with an inherited prototype",
      `var d={__proto__:base,inputs:1};RED.nodes.registerType("x",d)`,
    ],
    ["numeric default key", `var d={defaults:{0:{value:1}}};RED.nodes.registerType("x",d)`],
    ["definition spread", `var d={...base,inputs:1};RED.nodes.registerType("x",d)`],
    ["defaults spread", `var d={defaults:{...base}};RED.nodes.registerType("x",d)`],
    ["defaults by reference", `var d={defaults:base};RED.nodes.registerType("x",d)`],
    ["computed credential key", `var d={credentials:{[k]:{}}};RED.nodes.registerType("x",d)`],
    ["inputs by reference", `var d={inputs:n,outputs:1};RED.nodes.registerType("x",d)`],
    ["outputs by reference", `var d={inputs:1,outputs:n};RED.nodes.registerType("x",d)`],
    ["string port counts", `var d={inputs:"1",outputs:"1"};RED.nodes.registerType("x",d)`],
    [
      "default output count by reference",
      `var d={inputs:1,outputs:1,defaults:{outputs:{value:n}}};RED.nodes.registerType("x",d)`,
    ],
    ["category by reference", `var d={category:c};RED.nodes.registerType("x",d)`],
    ["field by reference", `var d={defaults:{a:f}};RED.nodes.registerType("x",d)`],
    ["field type by reference", `var d={defaults:{a:{value:"",type:T}}};RED.nodes.registerType("x",d)`],
    [
      "field required by reference",
      `var d={defaults:{a:{value:"",required:r}}};RED.nodes.registerType("x",d)`,
    ],
    ["field spread", `var d={defaults:{a:{...base}}};RED.nodes.registerType("x",d)`],
  ])("leaves the type unknown when the definition is %s", (_name, script) => {
    expect(types(script)).toEqual([]);
  });

  it("resolves RED.settings.get defaults from runtime settings, numbers and booleans only", () => {
    const html = page(
      `var d={defaults:{version:{value:RED.settings.get("xVersion",0)}}};RED.nodes.registerType("x",d)`,
    );
    const version = (settings?: Record<string, unknown>) =>
      extractPalette(html, [], settings)[0].defaults.version;
    const unresolved = { value: null, type: "expression", required: false, unresolved: true };
    expect(version({ xVersion: 7 })).toEqual({ value: 7, type: "number", required: false });
    expect(version()).toEqual(unresolved);
    expect(version({ xVersion: "secret" })).toEqual(unresolved);
  });

  it("flags a config reference whose default cannot be determined", () => {
    const html = page(`var d={defaults:{server:{value:pick(),type:"server"}}};RED.nodes.registerType("x",d)`);
    expect(extractPalette(html)[0].defaults.server).toEqual({
      value: null,
      type: "config",
      config_type: "server",
      required: false,
      unresolved: true,
    });
  });

  it("never copies a setting whose name looks secret", () => {
    const html = page(
      `var d={defaults:{pin:{value:RED.settings.get("alarmPassword",0)}}};RED.nodes.registerType("x",d)`,
    );
    expect(extractPalette(html, [], { alarmPassword: 123456 })[0].defaults.pin).toEqual({
      value: null,
      type: "expression",
      required: false,
      unresolved: true,
    });
  });

  it("flags by-reference defaults, but not undefined ones or inline definitions", () => {
    const def = `{defaults:{a:{value:list},b:{value:void 0},c:{value:undefined}}}`;
    const plain = { value: null, type: "expression", required: false };
    const viaVariable = extractPalette(page(`var list=[1],d=${def};RED.nodes.registerType("x",d)`));
    expect(viaVariable[0].defaults).toEqual({ a: { ...plain, unresolved: true }, b: plain, c: plain });
    const inline = extractPalette(page(`var list=[1];RED.nodes.registerType("x",${def})`));
    expect(inline[0].defaults).toEqual({ a: plain, b: plain, c: plain });
  });

  it("allows comments before the definition when acorn rejects the script", () => {
    const script = `RED.nodes.registerType("x", /* a *//* b */ // c\n {inputs:1});var = ;`;
    expect(types(script)).toEqual(["x"]);
  });

  it("does not borrow an unrelated object when acorn rejects the script", () => {
    expect(types(`RED.nodes.registerType("x",d);var other={inputs:3};var = ;`)).toEqual([]);
  });
});

describe("helpSummary", () => {
  it("returns undefined for empty help and decodes numeric entities", () => {
    expect(helpSummary("<p>   </p><p> </p>")).toBeUndefined();
    expect(helpSummary("<p>Temp &#176;C &mdash; ok</p><p>more</p>")).toBe("Temp °C — ok");
  });

  it("keeps out-of-range numeric entities as raw text instead of throwing", () => {
    expect(helpSummary("<p>Sensor &#99999999; reading &#x110000; &amp; more</p><p>second</p>")).toBe(
      "Sensor &#99999999; reading &#x110000; & more",
    );
    expect(helpSummary("<p>Surrogate &#xD800; entity</p>")).toBe("Surrogate &#xD800; entity");
  });
});
