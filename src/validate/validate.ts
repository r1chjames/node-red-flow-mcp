import { parse } from "acorn";
import type { ErrorCode } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import { isConfigNode, isStructuralNode, referencedType } from "../nodes.js";
import { findRedactedPlaceholder, REDACTED } from "../sensitive.js";
import { computeBlastRadius, schemaLookup } from "./blast.js";
import { checkJsonata } from "./jsonata.js";
import type {
  DraftInput,
  NodeSchemaLike,
  SchemaDefault,
  ValidateOptions,
  ValidateResult,
  ValidationError,
  ValidationWarning,
} from "./types.js";

/*
 * Validator API
 * -------------
 * `validateDraft(draft, options?)` -> `{ ok, errors, warnings, blast_radius }`.
 * `computeBlastRadius(draft, options?)` lives in ./blast.ts.
 *
 * `draft` is a staged Draft (`flows` + `ops`); `options`:
 *   - `schemas`: Map | Record | NodeSchema[] | (type)=>schema | {get(type)}. When
 *     provided, unknown non-built-in node types are rejected with
 *     ERR_UNKNOWN_NODE_TYPE and schema defaults drive required-field, config-ref,
 *     input/output and unreachable checks.
 *   - `base_flows`: previous live flows. Enables delete+recreate credential
 *     detection and base-diff blast-radius touched ids. A Draft keeps no base
 *     snapshot, so without `base_flows` delete+recreate is undetectable — only
 *     explicit empty/blank credential objects are flagged.
 *   - `touched`: extra node ids to include in blast radius.
 *   - `protectedFlows`: ids/labels (or iterable of either) considered protected;
 *     combined with `tab.protected === true`. The deploy/inject/diff callers
 *     inject the #31 env/file allowlist.
 *   - `context_stores` / `multiple_context_stores`: context_store_unqualified is
 *     warned only when more than one store is configured.
 *
 * Decisions:
 *   - Invalid `switch` regex maps to ERR_SCHEMA_VALIDATION (it is a field syntax
 *     problem, not JSONata); JSONata expressions map to ERR_JSONATA_SYNTAX.
 *   - Subflow instances (`type: "subflow:<id>"`) with no matching subflow
 *     definition are ERR_SCHEMA_VALIDATION (not ERR_UNKNOWN_NODE_TYPE).
 *   - Credential values are never echoed in messages; only field paths.
 *   - Unreachable warnings are per flow tab scope and skip subflow definitions.
 *   - Blast radius: touched_tabs are directly touched tabs (or parents of touched
 *     nodes); subflow fan-out tabs appear in `subflow_fanout` and, when protected,
 *     in `protected_tabs` / `protected_flow`.
 *   - Pure module: no network, filesystem or timers; only acorn + local imports.
 */

const BUILT_IN_TYPES = new Set(["tab", "subflow", "group", "comment"]);
const SOURCE_TYPES = new Set(["inject", "link in", "mqtt in", "catch"]);
const EXCLUDED_UNREACHABLE = new Set(["debug", "link out", "comment", "group", "tab", "subflow"]);
const HARDWARE_PATTERN =
  /^mqtt|^homeassistant|server-state-changed|^ha-|zigbee|zwave|shelly|esphome|modbus|knx|gpio|serial/i;
const FALLBACK_CONFIG_REFS: [string, string][] = [
  ["broker", "mqtt-broker"],
  ["tls", "tls-config"],
  ["server", "server"],
];

type AstNode = { type?: string; [key: string]: unknown };

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

interface ParsedJs {
  ok: true;
  ast: unknown;
}

interface JsParseError {
  ok: false;
  message: string;
  line: number;
  column: number;
}

function parseJs(source: string): ParsedJs | JsParseError {
  try {
    const ast = parse(source, {
      ecmaVersion: "latest",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      locations: true,
    });
    return { ok: true, ast };
  } catch (error) {
    const err = error as { message?: string; loc?: { line?: number; column?: number } };
    return {
      ok: false,
      message: err.message ?? "Syntax error",
      line: err.loc?.line ?? 1,
      column: (err.loc?.column ?? 0) + 1,
    };
  }
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function schemaOutputs(schema: NodeSchemaLike | undefined): number | undefined {
  const outputs = schema?.outputs;
  if (typeof outputs === "number") return outputs;
  if (!outputs) return undefined;
  if (typeof outputs.count === "number") return outputs.count;
  if (typeof outputs.min === "number") return outputs.min;
  return undefined;
}

function effectiveOutputs(node: NodeRedNode, schema: NodeSchemaLike | undefined, wirePorts: number): number {
  if (node.type === "switch") {
    const rules = Array.isArray(node.rules)
      ? node.rules.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
      : [];
    if (rules.length > 0) {
      const otherwise = node.otherwise === true || node.otherwise === "true";
      return rules.length + (otherwise ? 1 : 0);
    }
    const declared = numeric(node.outputs);
    if (declared !== undefined) return declared;
    return schemaOutputs(schema) ?? wirePorts;
  }
  if (node.type === "function") {
    const declared = numeric(node.outputs);
    if (declared !== undefined) return declared;
    return schemaOutputs(schema) ?? 1;
  }
  const declared = numeric(node.outputs);
  if (declared !== undefined) return declared;
  return schemaOutputs(schema) ?? wirePorts;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function hasBlankCredential(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0 || value.some(hasBlankCredential);
  if (typeof value === "object") {
    const values = Object.values(value as Record<string, unknown>);
    return values.length === 0 || values.some(hasBlankCredential);
  }
  return false;
}

function credentialRiskReason(credentials: unknown): string | undefined {
  if (credentials === null || typeof credentials !== "object" || Array.isArray(credentials)) {
    return "credentials must be a non-empty object";
  }
  const record = credentials as Record<string, unknown>;
  if (Object.keys(record).length === 0) return "credentials object is empty";
  if (hasBlankCredential(record)) return "credentials contain a blank, null or empty value";
  return undefined;
}

function jsonataExpressionForChange(rule: Record<string, unknown>): { field: string; expr: string }[] {
  const checks: { field: string; expr: string }[] = [];
  if (rule.fromt === "jsonata" && typeof rule.from === "string" && rule.from !== "") {
    checks.push({ field: "from", expr: rule.from });
  }
  if (rule.tot === "jsonata" && typeof rule.to === "string" && rule.to !== "") {
    checks.push({ field: "to", expr: rule.to });
  }
  if (rule.vt === "jsonata") {
    if (typeof rule.v === "string" && rule.v !== "") checks.push({ field: "v", expr: rule.v });
    else if (typeof rule.value === "string" && rule.value !== "") {
      checks.push({ field: "value", expr: rule.value });
    }
  }
  return checks;
}

function analyzeFunctionAst(ast: unknown): { hasReturn: boolean; hasSend: boolean; badContextCalls: number } {
  let hasReturn = false;
  let hasSend = false;
  let badContextCalls = 0;

  const visit = (node: AstNode): void => {
    if (node.type === "ReturnStatement") {
      hasReturn = true;
      return;
    }
    if (node.type === "CallExpression") {
      const callee = node.callee;
      if (isAstNode(callee)) {
        if (callee.type === "Identifier" && callee.name === "send") hasSend = true;
        if (
          callee.type === "MemberExpression" &&
          callee.computed !== true &&
          isAstNode(callee.property) &&
          callee.property.name === "send" &&
          isAstNode(callee.object) &&
          callee.object.type === "Identifier" &&
          callee.object.name === "node"
        ) {
          hasSend = true;
        }
        if (
          callee.type === "MemberExpression" &&
          callee.computed !== true &&
          isAstNode(callee.property) &&
          callee.property.name === "set" &&
          isAstNode(callee.object) &&
          callee.object.type === "Identifier" &&
          (callee.object.name === "global" || callee.object.name === "flow")
        ) {
          const args = Array.isArray(node.arguments) ? node.arguments : [];
          const third = args[2];
          const thirdMissing = args.length < 3;
          const thirdIsUndefined =
            isAstNode(third) &&
            ((third.type === "Literal" && third.value === null) ||
              (third.type === "Identifier" && third.name === "undefined"));
          if (thirdMissing || thirdIsUndefined) badContextCalls++;
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      if (Array.isArray(value)) {
        for (const item of value) visitChild(item);
      } else {
        visitChild(value);
      }
    }
  };
  const visitChild = (child: unknown): void => {
    if (!isAstNode(child)) return;
    // Do not descend into nested function bodies: return/send/context there
    // do not count as this function node's own outcome.
    if (
      child.type === "FunctionDeclaration" ||
      child.type === "FunctionExpression" ||
      child.type === "ArrowFunctionExpression"
    ) {
      return;
    }
    visit(child);
  };
  visitChild(ast);
  return { hasReturn, hasSend, badContextCalls };
}

function isProtectedStoreCount(options: ValidateOptions): boolean {
  if (options.multiple_context_stores !== undefined) return options.multiple_context_stores;
  const stores = options.context_stores;
  if (!stores) return false;
  if (Array.isArray(stores)) return stores.length > 1;
  return (stores.global?.length ?? 0) + (stores.flow?.length ?? 0) > 1;
}

/** Stable JSON for comparing one node between the draft and the live base. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

const DEMOTABLE_CODES = new Set<ErrorCode>([
  "ERR_SCHEMA_VALIDATION",
  "ERR_UNKNOWN_NODE_TYPE",
  "ERR_CONFIG_REF_MISSING",
  "ERR_WIRE_PORT_OOB",
  "ERR_CROSS_TAB_WIRE",
  "ERR_JS_SYNTAX",
  "ERR_JSONATA_SYNTAX",
]);

function errorKey(error: ValidationError): string {
  return JSON.stringify([error.code, error.node_id ?? null, error.field ?? null, error.message]);
}

/**
 * An error the live base already reports on a node the draft leaves identical is
 * reported as a warning instead: a deploy must not be blocked by a problem that
 * already exists on an untouched node. Errors the draft itself causes on an
 * untouched node (for example a wire to a node the draft removed) are kept.
 */
function demotePreExistingErrors(
  errors: ValidationError[],
  warnings: ValidationWarning[],
  flows: NodeRedNode[],
  base: NodeRedNode[],
  baseErrors: ValidationError[],
): ValidationError[] {
  const baseJson = new Map(base.map((node) => [node.id, canonicalJson(node)] as const));
  const draftJson = new Map(flows.map((node) => [node.id, canonicalJson(node)] as const));
  const baseKeys = new Set(baseErrors.map(errorKey));
  return errors.filter((error) => {
    const nodeId = error.node_id;
    if (nodeId === undefined || !DEMOTABLE_CODES.has(error.code)) return true;
    const before = baseJson.get(nodeId);
    if (before === undefined || draftJson.get(nodeId) !== before) return true;
    if (!baseKeys.has(errorKey(error))) return true;
    warnings.push({
      code: "pre_existing_error",
      message: `${error.message} (already present on untouched live node '${nodeId}')`,
      node_id: nodeId,
      ...(error.field !== undefined ? { field: error.field } : {}),
      original_code: error.code,
    });
    return false;
  });
}

export function validateDraft(draft: DraftInput, options: ValidateOptions = {}): ValidateResult {
  const flows = draft.flows;
  const base = options.base_flows ?? [];
  const errors: ValidationError[] = [];
  const warnings: ValidationWarning[] = [];
  const lookup = schemaLookup(options.schemas);
  const schemasProvided = options.schemas !== undefined;
  const schemas = new Map<string, NodeSchemaLike | undefined>();

  const byId = new Map<string, NodeRedNode>();
  for (const node of flows) {
    if (byId.has(node.id)) {
      errors.push({
        code: "ERR_SCHEMA_VALIDATION",
        message: `Duplicate node id '${node.id}'`,
        node_id: node.id,
        field: "id",
      });
    } else {
      byId.set(node.id, node);
    }
  }
  const schemaFor = (type: string): NodeSchemaLike | undefined => {
    if (!schemas.has(type)) schemas.set(type, lookup(type));
    return schemas.get(type);
  };

  const tabIds = new Set(flows.filter((n) => n.type === "tab").map((n) => n.id));
  const subflowDefIds = new Set(flows.filter((n) => n.type === "subflow").map((n) => n.id));

  // Structural checks: unknown type, subflow instance, z parent, wires targets/ports.
  for (const node of flows) {
    const placeholderPath = findRedactedPlaceholder(node);
    if (placeholderPath !== undefined) {
      errors.push({
        code: "ERR_SCHEMA_VALIDATION",
        message: `Node '${node.id}' field '${placeholderPath}' contains the redaction placeholder '${REDACTED}'; supply the real value`,
        node_id: node.id,
        field: placeholderPath,
      });
    }
    const schema = schemaFor(node.type);

    if (node.type.startsWith("subflow:")) {
      const defId = node.type.slice("subflow:".length);
      if (!subflowDefIds.has(defId)) {
        errors.push({
          code: "ERR_SCHEMA_VALIDATION",
          message: `Subflow instance '${node.id}' references missing subflow definition '${defId}'`,
          node_id: node.id,
          field: "type",
        });
      }
    } else if (schemasProvided && !BUILT_IN_TYPES.has(node.type) && !schema) {
      errors.push({
        code: "ERR_UNKNOWN_NODE_TYPE",
        message: `Unknown node type '${node.type}'`,
        node_id: node.id,
        field: "type",
      });
    }

    const configNode = isConfigNode(node, schema);
    if (node.type !== "tab" && node.type !== "subflow") {
      if (configNode) {
        // Config nodes live without a flow parent; a dangling z is still invalid.
        if (typeof node.z === "string" && !tabIds.has(node.z) && !subflowDefIds.has(node.z)) {
          errors.push({
            code: "ERR_SCHEMA_VALIDATION",
            message: `Invalid flow parent '${node.z}' for node '${node.id}'`,
            node_id: node.id,
            field: "z",
          });
        }
      } else if (typeof node.z !== "string" || (!tabIds.has(node.z) && !subflowDefIds.has(node.z))) {
        errors.push({
          code: "ERR_SCHEMA_VALIDATION",
          message:
            typeof node.z === "string"
              ? `Invalid flow parent '${node.z}' for node '${node.id}'`
              : `Missing flow parent (z) for node '${node.id}'`,
          node_id: node.id,
          field: "z",
        });
      }
    }

    if (Array.isArray(node.wires)) {
      const ports = node.wires.length;
      const outputs = effectiveOutputs(node, schema, ports);
      for (let port = 0; port < ports; port++) {
        const raw = node.wires[port];
        const targets = Array.isArray(raw)
          ? raw.filter((t): t is string => typeof t === "string")
          : typeof raw === "string"
            ? [raw]
            : [];
        if (targets.length === 0) continue;
        if (port >= outputs) {
          errors.push({
            code: "ERR_WIRE_PORT_OOB",
            message: `Wire port ${port} is out of bounds (effective outputs: ${outputs})`,
            node_id: node.id,
            field: `wires[${port}]`,
            port,
            effective_outputs: outputs,
          });
        }
        for (const targetId of targets) {
          const target = byId.get(targetId);
          if (!target) {
            errors.push({
              code: "ERR_SCHEMA_VALIDATION",
              message: `Wire target '${targetId}' does not exist`,
              node_id: node.id,
              field: `wires[${port}]`,
              target_id: targetId,
            });
            continue;
          }
          const targetSchema = schemaFor(target.type);
          if (isStructuralNode(target.type) || isConfigNode(target, targetSchema)) {
            errors.push({
              code: "ERR_SCHEMA_VALIDATION",
              message: `Wire target '${targetId}' is a ${target.type} node and cannot receive messages`,
              node_id: node.id,
              field: `wires[${port}]`,
              target_id: targetId,
            });
            continue;
          }
          if (typeof node.z === "string" && typeof target.z === "string" && node.z !== target.z) {
            errors.push({
              code: "ERR_CROSS_TAB_WIRE",
              message: `Wire from '${node.id}' (${node.z}) crosses to '${targetId}' (${target.z}); use link out/link in`,
              node_id: node.id,
              field: `wires[${port}]`,
              target_id: targetId,
              target_tab_id: target.z,
            });
          }
        }
      }
    }

    // Schema checks.
    if (schema) {
      for (const [field, def] of Object.entries(schema.defaults ?? {})) {
        if (!def) continue;
        if (field === "id" || field === "type" || field === "z" || field === "credentials") continue;
        if (def.required === true && (node[field] === undefined || node[field] === null)) {
          errors.push({
            code: "ERR_SCHEMA_VALIDATION",
            message: `Missing required field '${field}' for ${node.type} node '${node.id}'`,
            node_id: node.id,
            field,
          });
        }
      }
      const configDefaults: [string, SchemaDefault][] = Object.entries(schema.defaults ?? {}).filter(
        (entry): entry is [string, SchemaDefault] => {
          const def = entry[1];
          return Boolean(def && def.type === "config" && def.config_type);
        },
      );
      for (const [field, def] of configDefaults) {
        checkConfigRef(node, field, def.config_type as string, byId, errors);
      }
    } else {
      for (const [field, configType] of FALLBACK_CONFIG_REFS) {
        if (configType === node.type) continue;
        checkConfigRef(node, field, configType, byId, errors);
      }
    }

    // Switch rules: regex syntax + JSONata expressions.
    if (node.type === "switch" && Array.isArray(node.rules)) {
      node.rules.forEach((rawRule, index) => {
        if (typeof rawRule !== "object" || rawRule === null) return;
        const rule = rawRule as Record<string, unknown>;
        const regexField =
          typeof rule.r === "string" && rule.r !== ""
            ? { field: "r", pattern: rule.r }
            : (rule.t === "regex" ||
                  rule.vt === "regex" ||
                  (typeof rule.t === "string" && rule.t.includes("regex"))) &&
                typeof rule.v === "string" &&
                rule.v !== ""
              ? { field: "v", pattern: rule.v }
              : undefined;
        if (regexField) {
          try {
            new RegExp(regexField.pattern);
          } catch (error) {
            errors.push({
              code: "ERR_SCHEMA_VALIDATION",
              message: `Invalid switch regex: ${(error as Error).message}`,
              node_id: node.id,
              field: `rules[${index}].${regexField.field}`,
            });
          }
        }
        const expressions: { field: string; expr: string }[] = [];
        const isJsonata =
          rule.vt === "jsonata" ||
          rule.vt === "jsonata_exp" ||
          (typeof rule.t === "string" && rule.t.startsWith("jsonata"));
        if (isJsonata && typeof rule.v === "string" && rule.v !== "") {
          expressions.push({ field: "v", expr: rule.v });
        }
        for (const { field, expr } of expressions) {
          const check = checkJsonata(expr);
          if (!check.ok) {
            errors.push({
              code: "ERR_JSONATA_SYNTAX",
              message: `Invalid JSONata expression: ${check.message}`,
              node_id: node.id,
              field: `rules[${index}].${field}`,
              ...(check.position !== undefined ? { position: check.position } : {}),
            });
          }
        }
      });
    }

    // Change node rules: JSONata expressions only.
    if (node.type === "change" && Array.isArray(node.rules)) {
      node.rules.forEach((rawRule, index) => {
        if (typeof rawRule !== "object" || rawRule === null) return;
        for (const { field, expr } of jsonataExpressionForChange(rawRule as Record<string, unknown>)) {
          const check = checkJsonata(expr);
          if (!check.ok) {
            errors.push({
              code: "ERR_JSONATA_SYNTAX",
              message: `Invalid JSONata expression: ${check.message}`,
              node_id: node.id,
              field: `rules[${index}].${field}`,
              ...(check.position !== undefined ? { position: check.position } : {}),
            });
          }
        }
      });
    }

    // Credential presence risk on the node's own credentials object.
    if (hasOwn(node, "credentials")) {
      const reason = credentialRiskReason(node.credentials);
      if (reason) {
        errors.push({
          code: "ERR_CREDENTIAL_RISK",
          message: `${reason} on node '${node.id}'; omit untouched credential fields or update in place`,
          node_id: node.id,
          field: "credentials",
        });
      }
    }

    // Function node JS syntax + warnings from the AST.
    if (node.type === "function") {
      let funcAst: unknown;
      for (const field of ["func", "initialize", "finalize"]) {
        const source = node[field];
        if (typeof source !== "string") continue;
        const parsed = parseJs(source);
        if (!parsed.ok) {
          errors.push({
            code: "ERR_JS_SYNTAX",
            message: `${field}: ${parsed.message}`,
            node_id: node.id,
            field,
            line: parsed.line,
            column: parsed.column,
          });
          continue;
        }
        if (field === "func") funcAst = parsed.ast;
      }
      if (funcAst !== undefined) {
        const analysis = analyzeFunctionAst(funcAst);
        if (!analysis.hasReturn && !analysis.hasSend) {
          warnings.push({
            code: "function_missing_return",
            message: `Function node '${node.id}' has no return statement or node.send() call`,
            node_id: node.id,
            tab_id: typeof node.z === "string" ? node.z : undefined,
          });
        }
      }
      if (isProtectedStoreCount(options)) {
        for (const field of ["func", "initialize", "finalize"]) {
          const source = node[field];
          if (typeof source !== "string") continue;
          const parsed = parseJs(source);
          if (!parsed.ok) continue;
          const analysis = analyzeFunctionAst(parsed.ast);
          if (analysis.badContextCalls > 0) {
            warnings.push({
              code: "context_store_unqualified",
              message: `${node.type} node '${node.id}' calls ${field === "func" ? "" : `${field} `}global.set/flow.set without a third store argument (multiple context stores configured)`,
              node_id: node.id,
              field,
            });
          }
        }
      }
    }
  }

  // Delete+recreate config nodes when base flows are available.
  if (options.base_flows) {
    const baseIds = new Set(base.map((n) => n.id));
    const draftConfigs = flows.filter((n) => isConfigNode(n, schemaFor(n.type)));
    for (const oldNode of base) {
      const oldSchema = schemaFor(oldNode.type);
      if (!isConfigNode(oldNode, oldSchema)) continue;
      if (byId.has(oldNode.id)) continue;
      for (const newNode of draftConfigs) {
        if (baseIds.has(newNode.id)) continue;
        if (newNode.type !== oldNode.type) continue;
        const schemaCredentials = (schemaFor(newNode.type)?.credentials?.length ?? 0) > 0;
        const oldHasCreds = hasOwn(oldNode, "credentials");
        const newHasCreds = hasOwn(newNode, "credentials");
        if (!schemaCredentials && !oldHasCreds && !newHasCreds) continue;
        errors.push({
          code: "ERR_CREDENTIAL_RISK",
          message: `Config node '${oldNode.id}' (${oldNode.type}) was deleted and recreated as '${newNode.id}'; update in place to preserve credentials`,
          node_id: newNode.id,
          node_ids: [oldNode.id, newNode.id],
          field: "credential_preservation",
        });
      }
    }

    // Invariant 7: a tab new in this draft must deploy disabled; enabling it is a separate approved change.
    for (const node of flows) {
      if (node.type !== "tab" || baseIds.has(node.id) || node.d === true) continue;
      errors.push({
        code: "ERR_SCHEMA_VALIDATION",
        message: `New tab '${node.id}' must deploy disabled (d: true); enabling a new tab is a separate approved change`,
        node_id: node.id,
        field: "d",
      });
    }
  }

  // Per-tab scopes for warnings.
  const scopes = new Map<string, NodeRedNode[]>();
  for (const node of flows) {
    if (node.type === "tab" || node.type === "subflow") continue;
    if (typeof node.z !== "string") continue;
    if (!tabIds.has(node.z)) continue; // skip subflow definition members and orphaned/config nodes
    const list = scopes.get(node.z) ?? [];
    list.push(node);
    scopes.set(node.z, list);
  }

  for (const [tabId, nodes] of scopes) {
    const scopeIds = new Set(nodes.map((n) => n.id));

    // unreachable_node: BFS from source nodes along wires within the tab.
    const sources = nodes.filter((n) => {
      if (SOURCE_TYPES.has(n.type)) return true;
      const schema = schemaFor(n.type);
      return schema?.inputs === 0;
    });
    const reachable = new Set<string>();
    const adjacency = new Map<string, string[]>();
    for (const node of nodes) {
      const targets: string[] = [];
      if (Array.isArray(node.wires)) {
        for (const portTargets of node.wires) {
          if (!Array.isArray(portTargets)) continue;
          for (const t of portTargets) if (typeof t === "string" && scopeIds.has(t)) targets.push(t);
        }
      }
      adjacency.set(node.id, targets);
    }
    const queue = sources.map((n) => n.id);
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (reachable.has(id)) continue;
      reachable.add(id);
      for (const next of adjacency.get(id) ?? []) {
        if (!reachable.has(next)) queue.push(next);
      }
    }
    for (const node of nodes) {
      if (reachable.has(node.id)) continue;
      if (EXCLUDED_UNREACHABLE.has(node.type)) continue;
      if (isConfigNode(node, schemaFor(node.type))) continue;
      if (node.type.startsWith("subflow:")) {
        // Subflow instances are ordinary nodes; still warn if unreachable.
      }
      warnings.push({
        code: "unreachable_node",
        message: `Node '${node.id}' (${node.type}) is not reachable from any source in tab '${tabId}'`,
        node_id: node.id,
        tab_id: tabId,
      });
    }

    // hardware_tab_missing_catch.
    const hardware = nodes.filter((n) => HARDWARE_PATTERN.test(n.type));
    const hasCatch = nodes.some((n) => n.type === "catch");
    if (hardware.length > 0 && !hasCatch) {
      warnings.push({
        code: "hardware_tab_missing_catch",
        message: `Tab '${tabId}' has hardware/MQTT/HA nodes but no catch node`,
        tab_id: tabId,
        node_ids: hardware.map((n) => n.id),
      });
    }

    // overlapping_coords: 200x40 local node rectangles on the same tab.
    const positioned = nodes
      .filter((n) => n.type !== "group" && typeof n.x === "number" && typeof n.y === "number")
      .map((n) => ({ id: n.id, x: n.x as number, y: n.y as number }));
    for (let i = 0; i < positioned.length; i++) {
      for (let j = i + 1; j < positioned.length; j++) {
        const a = positioned[i];
        const b = positioned[j];
        if (Math.abs(a.x - b.x) < 200 && Math.abs(a.y - b.y) < 40) {
          warnings.push({
            code: "overlapping_coords",
            message: `Nodes '${a.id}' and '${b.id}' overlap on tab '${tabId}'`,
            node_ids: [a.id, b.id],
            tab_id: tabId,
          });
        }
      }
    }
  }

  // duplicate_mqtt_subscription: same broker + topic across "mqtt in" nodes.
  const subscriptions = new Map<string, NodeRedNode[]>();
  for (const node of flows) {
    if (node.type !== "mqtt in") continue;
    const broker = typeof node.broker === "string" ? node.broker : "";
    const topic = typeof node.topic === "string" ? node.topic : "";
    if (broker === "" && topic === "") continue;
    const key = `${broker}\u0000${topic}`;
    const list = subscriptions.get(key) ?? [];
    list.push(node);
    subscriptions.set(key, list);
  }
  for (const nodes of subscriptions.values()) {
    if (nodes.length < 2) continue;
    warnings.push({
      code: "duplicate_mqtt_subscription",
      message: `${nodes.length} mqtt in nodes subscribe to the same broker and topic`,
      node_ids: nodes.map((n) => n.id),
      ...(typeof nodes[0].z === "string" ? { tab_id: nodes[0].z } : {}),
    });
  }

  let blocking = errors;
  if (options.base_flows !== undefined && errors.length > 0) {
    const baseOptions: ValidateOptions = { ...options };
    delete baseOptions.base_flows;
    const baseErrors = validateDraft({ flows: base, ops: [] }, baseOptions).errors;
    blocking = demotePreExistingErrors(errors, warnings, flows, base, baseErrors);
  }
  const blast_radius = computeBlastRadius(draft, options);
  return { ok: blocking.length === 0, errors: blocking, warnings, blast_radius };
}

function checkConfigRef(
  node: NodeRedNode,
  field: string,
  configType: string,
  byId: Map<string, NodeRedNode>,
  errors: ValidationError[],
): void {
  const raw = node[field];
  const values: string[] =
    typeof raw === "string"
      ? [raw]
      : Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : [];
  const expected = referencedType(configType);
  for (const value of values) {
    if (value === "") continue;
    const target = byId.get(value);
    if (!target || target.type !== expected) {
      errors.push({
        code: "ERR_CONFIG_REF_MISSING",
        message: `Field '${field}' references '${value}' but no ${expected} node with that id exists`,
        node_id: node.id,
        field,
        config_type: expected,
      });
    }
  }
}
