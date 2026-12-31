import { parse } from "acorn";
import type { NodeSetInfo } from "../nodered/types.js";
import { SENSITIVE_KEY } from "../sensitive.js";

/** How a default value was written in the node definition. */
export type DefaultValueType =
  | "string"
  | "number"
  | "boolean"
  | "array"
  | "object"
  | "null"
  | "config"
  | "expression";

export interface DefaultField {
  /** Literal default value; null when the definition computes it at runtime or points at a config node. */
  value: unknown;
  type: DefaultValueType;
  required: boolean;
  /** Config node type when `type: "config"`, e.g. "mqtt-broker". */
  config_type?: string;
  /** The editor would fill this field but its value could not be determined: supply it explicitly. */
  unresolved?: true;
}

/**
 * Output port count. Static nodes report `{dynamic: false, count: N}`. Nodes whose
 * output count is configurable (function, switch, delay, trigger — the Node-RED
 * convention of a numeric `defaults.outputs`) report `{dynamic: true, min: N}`, where
 * `min` is the declared default output count.
 */
export type NodeOutputs = { dynamic: false; count: number } | { dynamic: true; min: number };

export interface NodeSchema {
  type: string;
  module?: string;
  category?: string;
  defaults: Record<string, DefaultField>;
  /** Credential key names only; credential values never exist in the palette source. */
  credentials: string[];
  inputs: number;
  outputs: NodeOutputs;
  /** First paragraph of the `<script data-help-name="type">` block, HTML stripped. */
  help_summary?: string;
}

type AstNode = { type?: string; [key: string]: unknown };
const UNKNOWN = Symbol("unknown");

function isAstNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";
}

function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (!isAstNode(node)) return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    walk(value, visit);
  }
}

function propertyKey(key: unknown): string | undefined {
  if (!isAstNode(key)) return undefined;
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

function objectProps(node: AstNode): Map<string, AstNode> {
  const props = new Map<string, AstNode>();
  const raw = Array.isArray(node.properties) ? node.properties : [];
  for (const prop of raw) {
    if (!isAstNode(prop) || prop.type !== "Property" || prop.computed === true) continue;
    const key = propertyKey(prop.key);
    if (key !== undefined && isAstNode(prop.value)) props.set(key, prop.value);
  }
  return props;
}

/** Evaluates a JS literal (possibly nested arrays/objects); anything computed is `UNKNOWN`. */
function literal(node: AstNode | undefined): unknown {
  if (!node) return UNKNOWN;
  switch (node.type) {
    case "Literal": {
      if (node.regex !== undefined) return UNKNOWN;
      return node.value;
    }
    case "TemplateLiteral": {
      const expressions = Array.isArray(node.expressions) ? node.expressions : [];
      const quasis = Array.isArray(node.quasis) ? node.quasis : [];
      if (expressions.length > 0 || quasis.length !== 1) return UNKNOWN;
      const quasi = quasis[0] as AstNode | undefined;
      const cooked = (quasi?.value as { cooked?: unknown } | undefined)?.cooked;
      return typeof cooked === "string" ? cooked : UNKNOWN;
    }
    case "UnaryExpression": {
      // Minified bundles write booleans as `!0` and `!1`.
      if (node.operator === "!" && isAstNode(node.argument) && node.argument.type === "Literal") {
        const operand = node.argument.value;
        return operand === 0 || operand === 1 ? operand === 0 : UNKNOWN;
      }
      if ((node.operator !== "-" && node.operator !== "+") || !isAstNode(node.argument)) return UNKNOWN;
      const operand = literal(node.argument);
      if (typeof operand !== "number") return UNKNOWN;
      return node.operator === "-" ? -operand : operand;
    }
    case "ArrayExpression": {
      const elements = Array.isArray(node.elements) ? node.elements : [];
      const result: unknown[] = [];
      for (const element of elements) {
        if (element === null) {
          result.push(null);
          continue;
        }
        const value = literal(element as AstNode);
        if (value === UNKNOWN) return UNKNOWN;
        result.push(value);
      }
      return result;
    }
    case "ObjectExpression": {
      const result: Record<string, unknown> = {};
      const raw = Array.isArray(node.properties) ? node.properties : [];
      for (const prop of raw) {
        if (!isAstNode(prop) || prop.type !== "Property" || prop.computed === true) return UNKNOWN;
        const key = propertyKey(prop.key);
        const value = literal(prop.value as AstNode);
        if (key === undefined || value === UNKNOWN) return UNKNOWN;
        result[key] = value;
      }
      return result;
    }
    default:
      return UNKNOWN;
  }
}

function valueType(value: unknown): DefaultValueType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "object":
      return "object";
    default:
      return "expression";
  }
}

/** Key of a `RED.settings.get("key", …)` call. */
function settingKey(node: AstNode | undefined): string | undefined {
  if (node?.type !== "CallExpression" || !isAstNode(node.callee)) return undefined;
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.computed === true) return undefined;
  if (propertyKey(callee.property) !== "get" || !isAstNode(callee.object)) return undefined;
  const owner = callee.object;
  if (owner.type !== "MemberExpression" || owner.computed === true) return undefined;
  if (propertyKey(owner.property) !== "settings" || !isAstNode(owner.object)) return undefined;
  if (owner.object.type !== "Identifier" || owner.object.name !== "RED") return undefined;
  return stringArg((node.arguments as unknown[])[0]);
}

/**
 * Value of a `RED.settings.get("key", …)` default. Schemas reach read-tier clients, so only
 * numbers and booleans are copied, and never from a setting `get_settings` would redact.
 */
function runtimeSetting(node: AstNode | undefined, settings: Record<string, unknown>): unknown {
  const key = settingKey(node);
  if (key === undefined || SENSITIVE_KEY.test(key) || !Object.hasOwn(settings, key)) return undefined;
  const value = settings[key];
  return typeof value === "number" || typeof value === "boolean" ? value : undefined;
}

interface DefaultContext {
  /** `GET /settings` payload. */
  settings: Record<string, unknown>;
  /** Flag defaults that cannot be determined; off for inline definitions, which never had this. */
  flagUnresolved: boolean;
}

function isUndefined(node: AstNode | undefined): boolean {
  if (node === undefined) return true;
  if (node.type === "Identifier") return node.name === "undefined";
  return node.type === "UnaryExpression" && node.operator === "void";
}

function extractDefault(node: AstNode, context: DefaultContext): DefaultField {
  if (node.type !== "ObjectExpression") {
    const value = literal(node);
    if (value === UNKNOWN) return { value: null, type: "expression", required: false };
    return { value, type: valueType(value), required: false };
  }
  const props = objectProps(node);
  const required = literal(props.get("required")) === true;
  const configType = literal(props.get("type"));
  if (typeof configType === "string" && configType !== "") {
    const source = props.get("value");
    const value = literal(source);
    const unresolved = value === UNKNOWN && context.flagUnresolved && !isUndefined(source);
    return {
      value: value === UNKNOWN ? null : value,
      type: "config",
      config_type: configType,
      required,
      ...(unresolved ? { unresolved } : {}),
    };
  }
  const value = literal(props.get("value"));
  if (value === UNKNOWN) {
    // Runtime-computed defaults (RED.settings.functionTimeout, RED.validators, …)
    // keep the key and required flag but cannot be resolved statically.
    const source = props.get("value");
    const setting = runtimeSetting(source, context.settings);
    if (setting !== undefined) return { value: setting, type: valueType(setting), required };
    const unresolved = context.flagUnresolved && !isUndefined(source);
    return { value: null, type: "expression", required, ...(unresolved ? { unresolved } : {}) };
  }
  return { value, type: valueType(value), required };
}

function extractDefaults(node: AstNode | undefined, context: DefaultContext): Record<string, DefaultField> {
  const defaults: Record<string, DefaultField> = {};
  if (!node || node.type !== "ObjectExpression") return defaults;
  for (const [key, value] of objectProps(node)) {
    defaults[key] = extractDefault(value, context);
  }
  return defaults;
}

function extractCredentials(node: AstNode | undefined): string[] {
  if (!node || node.type !== "ObjectExpression") return [];
  const names: string[] = [];
  const raw = Array.isArray(node.properties) ? node.properties : [];
  for (const prop of raw) {
    if (!isAstNode(prop) || prop.type !== "Property" || prop.computed === true) continue;
    const key = propertyKey(prop.key);
    if (key !== undefined) names.push(key);
  }
  return names.sort();
}

function numericLiteral(node: AstNode | undefined): number | undefined {
  const value = literal(node);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractOutputs(staticNode: AstNode | undefined, defaultsNode: AstNode | undefined): NodeOutputs {
  const defaults =
    defaultsNode && defaultsNode.type === "ObjectExpression" ? objectProps(defaultsNode) : undefined;
  const defaultOutputs = defaults?.get("outputs");
  if (defaultOutputs && defaultOutputs.type === "ObjectExpression") {
    const value = literal(objectProps(defaultOutputs).get("value"));
    if (typeof value === "number") return { dynamic: true, min: value };
  }
  if (staticNode === undefined) return { dynamic: false, count: 0 };
  const declared = numericLiteral(staticNode);
  if (declared === undefined) return { dynamic: true, min: 0 };
  return { dynamic: false, count: declared };
}

function isRegisterTypeCallee(callee: unknown): boolean {
  if (!isAstNode(callee) || callee.type !== "MemberExpression" || callee.computed === true) return false;
  if (!isAstNode(callee.property) || callee.property.name !== "registerType") return false;
  if (!isAstNode(callee.object) || callee.object.type !== "MemberExpression") return false;
  if (!isAstNode(callee.object.property) || callee.object.property.name !== "nodes") return false;
  const root = callee.object.object;
  return isAstNode(root) && root.type === "Identifier" && root.name === "RED";
}

function stringArg(node: unknown): string | undefined {
  const value = literal(isAstNode(node) ? node : undefined);
  return typeof value === "string" ? value : undefined;
}

function schemaFromRegisterType(
  type: string,
  definition: AstNode,
  module: string | undefined,
  context: DefaultContext,
): NodeSchema {
  const props = objectProps(definition);
  const defaultsNode = props.get("defaults");
  const category = literal(props.get("category"));
  const inputs = numericLiteral(props.get("inputs")) ?? 0;
  const schema: NodeSchema = {
    type,
    ...(module !== undefined ? { module } : {}),
    ...(typeof category === "string" ? { category } : {}),
    defaults: extractDefaults(defaultsNode, context),
    credentials: extractCredentials(props.get("credentials")),
    inputs,
    outputs: extractOutputs(props.get("outputs"), defaultsNode),
  };
  return schema;
}

interface Binding {
  init: AstNode;
  /** Innermost block, function or program holding the declaration. */
  scope: AstNode;
}

interface NameIndex {
  /** How often each name occurs as a binding or reference (property names excluded). */
  occurrences: Map<string, number>;
  bindings: Map<string, Binding>;
}

const NAMED_MEMBERS = new Set(["Property", "MethodDefinition", "PropertyDefinition"]);

function indexNames(program: AstNode): NameIndex {
  const occurrences = new Map<string, number>();
  const bindings = new Map<string, Binding>();
  const visit = (node: unknown, scope: AstNode): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, scope);
      return;
    }
    if (!isAstNode(node)) return;
    if (node.type === "Identifier") {
      const name = node.name as string;
      occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
      return;
    }
    if (node.type === "VariableDeclarator" && isAstNode(node.id) && node.id.type === "Identifier") {
      if (isAstNode(node.init)) bindings.set(node.id.name as string, { init: node.init, scope });
    }
    const inner = /^(?:For.*Statement|BlockStatement|StaticBlock|SwitchStatement)$/.test(node.type ?? "")
      ? node
      : scope;
    for (const key in node) {
      // `a.name` and `{ name: … }` name a property, not a variable.
      if (key === "property" && node.type === "MemberExpression" && node.computed !== true) continue;
      if (key === "key" && NAMED_MEMBERS.has(node.type ?? "") && node.computed !== true) continue;
      const child = node[key];
      if (child !== null && typeof child === "object") visit(child, inner);
    }
  };
  visit(program, program);
  return { occurrences, bindings };
}

function encloses(scope: AstNode, node: AstNode): boolean {
  return (scope.start as number) <= (node.start as number) && (node.end as number) <= (scope.end as number);
}

/**
 * Follows `var a = {…}, b = a; registerType("t", b)` to the object literal. A name
 * resolves only when it occurs exactly twice in the script: its one declaration and
 * the use being followed. Any other occurrence could reassign, mutate or leak the
 * object, so the definition is treated as unresolvable rather than guessed.
 */
function resolveDefinition(node: AstNode, names: NameIndex): AstNode | undefined {
  let current = node;
  while (current.type === "Identifier") {
    const name = current.name as string;
    const binding = names.bindings.get(name);
    if (!binding || names.occurrences.get(name) !== 2 || !encloses(binding.scope, current)) return undefined;
    current = binding.init;
  }
  return current.type === "ObjectExpression" && isFullyDeclared(current) ? current : undefined;
}

function hasOnlyPlainProperties(node: AstNode): boolean {
  return (node.properties as AstNode[]).every((prop) => {
    if (prop.type !== "Property" || prop.computed === true || prop.kind !== "init") return false;
    const key = propertyKey(prop.key);
    // `__proto__: base` inherits fields; `objectProps` cannot represent other key kinds.
    return key !== undefined && key !== "__proto__";
  });
}

/** False when any part of the definition the schema reports would have to be guessed. */
function isFullyDeclared(definition: AstNode): boolean {
  if (!hasOnlyPlainProperties(definition)) return false;
  const props = objectProps(definition);
  if (props.has("category") && literal(props.get("category")) === UNKNOWN) return false;
  for (const key of ["inputs", "outputs"]) {
    if (props.has(key) && numericLiteral(props.get(key)) === undefined) return false;
  }
  for (const section of [props.get("defaults"), props.get("credentials")]) {
    if (section === undefined) continue;
    if (section.type !== "ObjectExpression" || !hasOnlyPlainProperties(section)) return false;
    for (const [name, field] of objectProps(section)) {
      if (field.type !== "ObjectExpression" || !hasOnlyPlainProperties(field)) return false;
      const descriptor = objectProps(field);
      // `defaults.outputs` overrides the static port count, so it must be known too.
      if (name === "outputs" && numericLiteral(descriptor.get("value")) === undefined) return false;
      for (const key of ["type", "required"]) {
        if (descriptor.has(key) && literal(descriptor.get(key)) === UNKNOWN) return false;
      }
    }
  }
  return true;
}

function schemasFromAst(
  program: AstNode,
  moduleAt: (offset: number) => string | undefined,
  scriptOffset: number,
  settings: Record<string, unknown>,
): NodeSchema[] {
  const schemas: NodeSchema[] = [];
  let names: NameIndex | undefined;
  walk(program, (node) => {
    if (node.type !== "CallExpression" || !isRegisterTypeCallee(node.callee)) return;
    const args = Array.isArray(node.arguments) ? (node.arguments as unknown[]) : [];
    const type = stringArg(args[0]);
    let definition = args[1];
    if (type === undefined || !isAstNode(definition)) return;
    const flagUnresolved = definition.type === "Identifier";
    if (definition.type === "Identifier") {
      names ??= indexNames(program);
      definition = resolveDefinition(definition, names);
    }
    if (!isAstNode(definition) || definition.type !== "ObjectExpression") return;
    const start = typeof node.start === "number" ? node.start : 0;
    schemas.push(
      schemaFromRegisterType(type, definition, moduleAt(scriptOffset + start), { settings, flagUnresolved }),
    );
  });
  return schemas;
}

/** Index of the matching close brace for `text[openIndex] === "{"`, skipping strings, comments and regexes. */
function findClosingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const char = text[i];
    if (char === '"' || char === "'" || char === "`") {
      i = skipString(text, i);
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (char === "/" && startsRegex(text, i)) {
      i = skipRegex(text, i);
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function skipString(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function startsRegex(text: string, index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const char = text[i];
    if (/\s/.test(char)) continue;
    return "(=,:;([!&|?{}".includes(char);
  }
  return true;
}

function skipRegex(text: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const char = text[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      i += 1;
      while (i < text.length && /[a-z]/i.test(text[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return text.length;
}

// shortcut: regex fallback only runs for script blocks acorn rejects; it reads the
// registerType literal's type, category, numeric inputs/outputs, defaults key names
// (value/required/type when literal) and credential key names. Upgrade by moving to a
// newer acorn or an error-tolerant parser if such script blocks become common.
function schemasFromRegex(text: string, module: string | undefined): NodeSchema[] {
  const schemas: NodeSchema[] = [];
  const call =
    /RED\.nodes\.registerType\s*\(\s*(["'])((?:\\.|(?!\1).)*)\1\s*,(?:\s|\(|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?=\{)/g;
  let match: RegExpExecArray | null;
  while ((match = call.exec(text)) !== null) {
    const type = match[2].replace(/\\(.)/g, "$1");
    const open = call.lastIndex;
    const close = findClosingBrace(text, open);
    if (close === -1) continue;
    const body = text.slice(open + 1, close);
    const categoryMatch = /\bcategory\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(body);
    const inputsMatch = /\binputs\s*:\s*(\d+)/.exec(body);
    const outputsMatch = /\boutputs\s*:\s*(\d+)/.exec(body);
    const defaultsMatch = /\bdefaults\s*:\s*\{/.exec(body);
    let defaults: Record<string, DefaultField> = {};
    if (defaultsMatch) {
      const defaultsOpen = open + 1 + defaultsMatch.index + defaultsMatch[0].length - 1;
      const defaultsClose = findClosingBrace(text, defaultsOpen);
      if (defaultsClose !== -1) defaults = regexDefaults(text.slice(defaultsOpen + 1, defaultsClose));
    }
    const credentialsMatch = /\bcredentials\s*:\s*\{/.exec(body);
    let credentials: string[] = [];
    if (credentialsMatch) {
      const credsOpen = open + 1 + credentialsMatch.index + credentialsMatch[0].length - 1;
      const credsClose = findClosingBrace(text, credsOpen);
      if (credsClose !== -1)
        credentials = Object.keys(regexDefaults(text.slice(credsOpen + 1, credsClose))).sort();
    }
    const hasNumericDefaultOutputs = typeof defaults.outputs?.value === "number";
    const outputs: NodeOutputs = hasNumericDefaultOutputs
      ? { dynamic: true, min: Number(defaults.outputs.value) }
      : outputsMatch
        ? { dynamic: false, count: Number(outputsMatch[1]) }
        : { dynamic: false, count: 0 };
    schemas.push({
      type,
      ...(module !== undefined ? { module } : {}),
      ...(categoryMatch ? { category: categoryMatch[2] } : {}),
      defaults,
      credentials,
      inputs: inputsMatch ? Number(inputsMatch[1]) : 0,
      outputs,
    });
  }
  return schemas;
}

/** Splits an object literal body on top-level commas, skipping strings, comments and regexes. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"' || char === "'" || char === "`") {
      i = skipString(text, i);
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (char === "/" && startsRegex(text, i)) {
      i = skipRegex(text, i);
      continue;
    }
    if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

function regexDefaults(body: string): Record<string, DefaultField> {
  const fields: Record<string, DefaultField> = {};
  for (const entry of splitTopLevel(body)) {
    const match = /^\s*(?:(["'])((?:\\.|(?!\1).)*)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]*)$/.exec(entry);
    if (!match) continue;
    const key = match[2] ?? match[3];
    const slice = match[4];
    const required = /\brequired\s*:\s*true\b/.test(slice);
    const configType = /\btype\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(slice);
    if (configType) {
      fields[key] = { value: null, type: "config", config_type: configType[2], required };
      continue;
    }
    const stringValue = /\bvalue\s*:\s*(["'])((?:\\.|(?!\1).)*)\1/.exec(slice);
    const numberValue = /\bvalue\s*:\s*(-?\d+(?:\.\d+)?)/.exec(slice);
    const boolValue = /\bvalue\s*:\s*(true|false)\b/.exec(slice);
    if (stringValue) {
      fields[key] = { value: stringValue[2].replace(/\\(.)/g, "$1"), type: "string", required };
    } else if (numberValue) {
      fields[key] = { value: Number(numberValue[1]), type: "number", required };
    } else if (boolValue) {
      fields[key] = { value: boolValue[1] === "true", type: "boolean", required };
    } else {
      fields[key] = { value: null, type: "expression", required };
    }
  }
  return fields;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};

function fromNumericEntity(code: number, entity: string): string {
  // Malformed HTML entities (&#99999999;, &#x110000;) must degrade to raw text,
  // never throw out of the whole palette extraction.
  const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return valid ? String.fromCodePoint(code) : `&${entity};`;
}

function decodeEntity(entity: string): string {
  if (entity.startsWith("#x") || entity.startsWith("#X")) {
    return fromNumericEntity(Number.parseInt(entity.slice(2), 16), entity);
  }
  if (entity.startsWith("#")) {
    return fromNumericEntity(Number.parseInt(entity.slice(1), 10), entity);
  }
  return NAMED_ENTITIES[entity.toLowerCase()] ?? `&${entity};`;
}

/** First paragraph of a help block as plain text. */
export function helpSummary(html: string): string | undefined {
  const text = html
    .replace(/<br\s*\/?>/gi, "\n\n")
    .replace(/<\/?(?:p|div|li|h[1-6]|tr|pre|blockquote|table)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (_whole, entity: string) => decodeEntity(entity));
  for (const paragraph of text.split(/\n\s*\n+/)) {
    const cleaned = paragraph.replace(/\s+/g, " ").trim();
    if (cleaned !== "") return cleaned;
  }
  return undefined;
}

function extractHelp(html: string): Map<string, string> {
  const help = new Map<string, string>();
  const script = /<script\b[^>]*\bdata-help-name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = script.exec(html)) !== null) {
    const type = match[1];
    if (help.has(type)) continue;
    const summary = helpSummary(match[2]);
    if (summary !== undefined) help.set(type, summary);
  }
  return help;
}

function isJavaScriptTag(attributes: string): boolean {
  const type = /\btype\s*=\s*["']([^"']*)["']/i.exec(attributes);
  if (!type) return true;
  return /^(?:text|application)\/(?:javascript|ecmascript)$/i.test(type[1].trim());
}

function moduleByTypeFromSets(nodeSets: NodeSetInfo[]): Map<string, string> {
  const modules = new Map<string, string>();
  for (const set of nodeSets) {
    const module =
      typeof set.module === "string" && set.module !== ""
        ? set.module
        : typeof set.name === "string" && set.name !== ""
          ? set.name
          : undefined;
    if (module === undefined || !Array.isArray(set.types)) continue;
    for (const type of set.types) {
      if (typeof type === "string" && !modules.has(type)) modules.set(type, module);
    }
  }
  return modules;
}

/**
 * Extracts per-type schemas from the palette HTML served by `GET /nodes`
 * (Accept: text/html), using the JSON module list from `GET /nodes`
 * (Accept: application/json) to map types to their owning module and `GET /settings`
 * to resolve defaults the editor reads with `RED.settings.get`.
 */
export function extractPalette(
  html: string,
  nodeSets: NodeSetInfo[] = [],
  settings: Record<string, unknown> = {},
): NodeSchema[] {
  const modulesByType = moduleByTypeFromSets(nodeSets);

  // `getAllNodeConfigs` prefixes every node set with `<!-- --- [red-module:<id>] --- -->`.
  const markers: Array<{ index: number; module: string }> = [];
  const marker = /<!--\s*---\s*\[red-module:([^\]]+)\]\s*---\s*-->/g;
  let markerMatch: RegExpExecArray | null;
  while ((markerMatch = marker.exec(html)) !== null) {
    const id = markerMatch[1];
    const slash = id.lastIndexOf("/");
    markers.push({ index: markerMatch.index, module: slash === -1 ? id : id.slice(0, slash) });
  }
  const moduleAt = (offset: number): string | undefined => {
    let found: string | undefined;
    for (const entry of markers) {
      if (entry.index > offset) break;
      found = entry.module;
    }
    return found;
  };

  const schemas = new Map<string, NodeSchema>();
  const script = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = script.exec(html)) !== null) {
    if (!isJavaScriptTag(scriptMatch[1])) continue;
    const body = scriptMatch[2];
    const scriptOffset = scriptMatch.index + scriptMatch[0].indexOf(">") + 1;
    let extracted: NodeSchema[];
    try {
      const program = parse(body, { ecmaVersion: "latest", sourceType: "script" });
      extracted = schemasFromAst(program as unknown as AstNode, moduleAt, scriptOffset, settings);
    } catch {
      const module = moduleAt(scriptOffset);
      extracted = schemasFromRegex(body, module);
    }
    for (const schema of extracted) {
      const module = modulesByType.get(schema.type) ?? schema.module;
      schemas.set(schema.type, module === undefined ? schema : { ...schema, module });
    }
  }

  const help = extractHelp(html);
  for (const [type, summary] of help) {
    const schema = schemas.get(type);
    if (schema && schema.help_summary === undefined) schema.help_summary = summary;
  }

  return [...schemas.values()].sort((a, b) => a.type.localeCompare(b.type));
}
