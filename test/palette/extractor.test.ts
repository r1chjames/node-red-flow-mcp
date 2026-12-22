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
