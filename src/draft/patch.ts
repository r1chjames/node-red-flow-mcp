import { McpError } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";
import { tierAllows, type Tier } from "../tiers.js";
import { isRefAlias, RefScope, refToId } from "./refs.js";
import type { DraftStore } from "./store.js";
import { draftMetadata, type Draft, type DraftMetadata, type DraftOpRecord } from "./types.js";

/** Structural mirror of the palette extractor's NodeSchema (keeps src/draft free of palette imports). */
export interface PatchDefaultField {
  value: unknown;
  type: string;
  required: boolean;
  config_type?: string;
  /** The editor would fill this field, but the palette could not determine its value. */
  unresolved?: true;
}

export interface PatchNodeSchema {
  defaults: Record<string, PatchDefaultField>;
  credentials: string[];
  inputs: number;
  outputs: { dynamic: false; count: number } | { dynamic: true; min: number };
}

export interface PatchSchemaSource {
  get(type: string): Promise<PatchNodeSchema | undefined>;
}

export interface AddTabOp {
  op: "add_tab";
  ref?: string;
  id?: string;
  label: string;
  info?: string;
}

export interface UpdateTabOp {
  op: "update_tab";
  id: string;
  fields: Record<string, unknown>;
}

export interface RemoveTabOp {
  op: "remove_tab";
  id: string;
  force?: boolean;
}

export interface AddSubflowOp {
  op: "add_subflow";
  ref?: string;
  id?: string;
  name: string;
  info?: string;
  category?: string;
  in?: unknown[];
  out?: unknown[];
  env?: unknown[];
}

export interface UpdateSubflowOp {
  op: "update_subflow";
  id: string;
  fields: Record<string, unknown>;
}

export interface AddNodeOp {
  op: "add_node";
  ref?: string;
  id?: string;
  z: string;
  type: string;
  [key: string]: unknown;
}

export interface UpdateNodeOp {
  op: "update_node";
  id: string;
  fields: Record<string, unknown>;
}

export interface RemoveNodeOp {
  op: "remove_node";
  id: string;
  force?: boolean;
}

export interface WireOp {
  op: "wire";
  from: string;
  port?: number;
  to: string;
}

export interface UnwireOp {
  op: "unwire";
  from: string;
  port?: number;
  to: string;
}

export interface CreateGroupOp {
  op: "create_group";
  ref?: string;
  id?: string;
  z: string;
  name: string;
  nodes: string[];
}

export interface AddCommentOp {
  op: "add_comment";
  ref?: string;
  id?: string;
  z: string;
  name?: string;
  info?: string;
  x?: number;
  y?: number;
}

export interface SetDisabledOp {
  op: "set_disabled";
  id: string;
  disabled: boolean;
}

export type PatchOp =
  | AddTabOp
  | UpdateTabOp
  | RemoveTabOp
  | AddSubflowOp
  | UpdateSubflowOp
  | AddNodeOp
  | UpdateNodeOp
  | RemoveNodeOp
  | WireOp
  | UnwireOp
  | CreateGroupOp
  | AddCommentOp
  | SetDisabledOp;

export interface ApplyPatchOptions {
  schemas?: PatchSchemaSource;
  callerTier?: Tier;
}

export interface ApplyPatchResult {
  flows: NodeRedNode[];
  refs: Record<string, string>;
  flowIds?: string[];
  touched: string[];
  newRefs: Record<string, string>;
}

export interface DraftPatchInput {
  draft_id: string;
  ownerClient: string;
  callerTier: Tier;
  ops: PatchOp[];
  schemas?: PatchSchemaSource;
  now?: () => number;
}

export interface PatchResult {
  draft_id: string;
  applied: number;
  seq: number;
  touched: string[];
  /** Aliases newly bound by this call (alias -> 16-hex id). */
  refs: Record<string, string>;
  draft: DraftMetadata;
}

interface WorkState {
  draftId: string;
  flows: NodeRedNode[];
  flowIds?: string[];
  scope: RefScope;
  schemas: PatchSchemaSource;
  callerTier: Tier;
  touched: string[];
}

const NO_SCHEMAS: PatchSchemaSource = { get: async () => undefined };
const STRUCTURAL_TYPES = new Set(["tab", "subflow", "group", "comment"]);
const RESERVED_ADD_KEYS = new Set(["op", "ref", "id", "z", "type", "fields"]);
const NODE_CORE_KEYS = new Set(["id", "type", "z", "credentials"]);
// Presentation/data fields whose value may coincidentally equal a config node id.
const NON_REFERENCE_KEYS = new Set([
  "id",
  "type",
  "z",
  "wires",
  "links",
  "credentials",
  "g",
  "name",
  "label",
  "info",
  "topic",
  "entity_id",
  "payload",
  "comment",
  "category",
  "color",
  "icon",
  "environment",
  "outputLabels",
  "func",
  "initialize",
  "finalize",
  "template",
  "once",
  "onceDelay",
  "x",
  "y",
  "w",
  "h",
  "d",
  "disabled",
]);
const NODE_WIDTH = 200;
const NODE_HEIGHT = 40;
const GROUP_PAD = 20;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isStructural(node: NodeRedNode): boolean {
  return STRUCTURAL_TYPES.has(node.type);
}

function isFlowDefinition(node: NodeRedNode): boolean {
  return node.type === "tab" || node.type === "subflow";
}

function isSubflowInstance(node: NodeRedNode): boolean {
  return node.type.startsWith("subflow:");
}

function flowOf(node: NodeRedNode): string | undefined {
  return typeof node.z === "string" && node.z !== "" ? node.z : undefined;
}

function flowInScope(state: Pick<WorkState, "flowIds">, flowId: string): boolean {
  return state.flowIds === undefined || state.flowIds.includes(flowId);
}

function isConfigNode(node: NodeRedNode): boolean {
  if (flowOf(node) !== undefined) return false;
  return !isStructural(node) && !isSubflowInstance(node);
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${label} must be an object`, {});
  }
  return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${label} must be a non-empty string`, {});
  }
  return value;
}

function assertExplicitId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0 || id.length > 128 || id.startsWith("$") || /\s/.test(id)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `invalid id: ${String(id)}`, { id });
  }
  return id;
}

function touch(state: WorkState, id: string): void {
  if (!state.touched.includes(id)) state.touched.push(id);
}

function assertFlowInScope(state: WorkState, flowId: string): void {
  if (state.flowIds !== undefined && !state.flowIds.includes(flowId)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `flow "${flowId}" is outside this draft's flow_ids scope`, {
      flow_id: flowId,
    });
  }
}

function requireFlow(state: WorkState, flowId: string): NodeRedNode {
  const flow = state.flows.find((node) => node.id === flowId && isFlowDefinition(node));
  if (!flow) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `parent flow "${flowId}" not found`, { flow_id: flowId });
  }
  return flow;
}

function requireNode(state: WorkState, id: string, label: string): NodeRedNode {
  const node = state.flows.find((candidate) => candidate.id === id);
  if (!node) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${label}: node "${id}" not found`, { id });
  }
  return node;
}

function resolveTarget(state: WorkState, value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${label} must be a non-empty id or $ref`, {});
  }
  return isRefAlias(value) ? state.scope.resolve(value) : value;
}

function allocateId(
  state: WorkState,
  op: { ref?: unknown; id?: unknown },
  opIndex: number,
  kind: string,
): string {
  if (op.ref !== undefined) {
    if (typeof op.ref !== "string") {
      throw new McpError("ERR_SCHEMA_VALIDATION", `invalid $ref alias: ${String(op.ref)}`, { ref: op.ref });
    }
    return state.scope.define(op.ref);
  }
  if (op.id !== undefined) return assertExplicitId(op.id);
  const existingIds = new Set(state.flows.map((node) => node.id));
  const refIds = new Set(Object.values(state.scope.snapshot()));
  for (let attempt = 0; ; attempt += 1) {
    // Deterministic id for an op without ref/id: hash of draft id + op position + kind.
    const alias = `$auto_${opIndex}_${kind}${attempt === 0 ? "" : `_${attempt}`}`;
    const id = refToId(state.draftId, alias);
    if (!existingIds.has(id) && !refIds.has(id)) return id;
  }
}

function assertUniqueId(state: WorkState, id: string): void {
  if (state.flows.some((node) => node.id === id)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `duplicate node id "${id}"`, { id });
  }
}

function isUnsetCredential(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

function assertCredentialsSafe(value: unknown, field: string): void {
  if (!isPlainRecord(value) || Object.keys(value).length === 0) {
    throw new McpError("ERR_CREDENTIAL_RISK", `${field} must be a non-empty credential object`, { field });
  }
  for (const [key, entry] of Object.entries(value)) {
    if (isUnsetCredential(entry)) {
      throw new McpError("ERR_CREDENTIAL_RISK", `credential "${key}" must not be blank, null or empty`, {
        field,
        key,
      });
    }
    if (isPlainRecord(entry)) assertCredentialsSafe(entry, `${field}.${key}`);
  }
}

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key !== "credentials" && isPlainRecord(value) && isPlainRecord(target[key])) {
      deepMerge(target[key] as Record<string, unknown>, value);
    } else {
      target[key] = value;
    }
  }
}

function referencesId(value: unknown, id: string, depth = 0): boolean {
  if (typeof value === "string") return value === id;
  if (Array.isArray(value)) return value.some((entry) => referencesId(entry, id, depth + 1));
  if (isPlainRecord(value) && depth < 8) {
    return Object.values(value).some((entry) => referencesId(entry, id, depth + 1));
  }
  return false;
}

function referencingNodes(state: WorkState, target: NodeRedNode): string[] {
  const refs: string[] = [];
  for (const node of state.flows) {
    if (node.id === target.id || isStructural(node)) continue;
    for (const [key, value] of Object.entries(node)) {
      if (NON_REFERENCE_KEYS.has(key)) continue;
      if (referencesId(value, target.id)) {
        refs.push(node.id);
        break;
      }
    }
  }
  return refs;
}

function cleanupRemovedIds(state: WorkState, removed: Set<string>): void {
  for (const node of state.flows) {
    const parent = flowOf(node);
    if (parent !== undefined && !flowInScope(state, parent)) continue;
    if (Array.isArray(node.wires)) {
      node.wires = node.wires.map((port) =>
        Array.isArray(port) ? port.filter((target) => !removed.has(String(target))) : port,
      );
    }
    if (Array.isArray(node.links)) {
      node.links = node.links.filter((target) => !removed.has(String(target)));
    }
    if (node.type === "group" && Array.isArray(node.nodes)) {
      node.nodes = node.nodes.filter((member) => !removed.has(String(member)));
    }
    if (typeof node.g === "string" && removed.has(node.g)) delete node.g;
  }
}

function syncDisabled(node: NodeRedNode, disabled: boolean): void {
  node.d = disabled;
  if (isFlowDefinition(node)) node.disabled = disabled;
}

function validateFieldsInput(fields: unknown): Record<string, unknown> {
  const record = requireObject(fields, "fields");
  if (Object.keys(record).length === 0) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "fields must contain at least one field", {});
  }
  return structuredClone(record);
}

function applyUpdateFlow(
  state: WorkState,
  op: { id: unknown; fields: unknown },
  expectedType: "tab" | "subflow",
  opName: string,
): void {
  const id = resolveTarget(state, op.id, `${opName}.id`);
  const node = requireNode(state, id, opName);
  if (node.type !== expectedType) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${opName}: node "${id}" is not a ${expectedType}`, { id });
  }
  assertFlowInScope(state, id);
  const incoming = validateFieldsInput(op.fields);
  if (Object.hasOwn(incoming, "id")) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${opName}: id cannot be changed`, { id });
  }
  if (Object.hasOwn(incoming, "type") && incoming.type !== node.type) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `${opName}: type cannot be changed`, { id });
  }
  delete incoming.type;
  let toggle: boolean | undefined;
  if (Object.hasOwn(incoming, "disabled") || Object.hasOwn(incoming, "d")) {
    const raw = Object.hasOwn(incoming, "disabled") ? incoming.disabled : incoming.d;
    if (typeof raw !== "boolean") {
      throw new McpError("ERR_SCHEMA_VALIDATION", `${opName}: disabled/d must be a boolean`, { id });
    }
    toggle = raw;
  }
  delete incoming.disabled;
  delete incoming.d;
  const resolved = state.scope.resolveDeep(incoming) as Record<string, unknown>;
  deepMerge(node as Record<string, unknown>, resolved);
  if (toggle !== undefined) syncDisabled(node, toggle);
  touch(state, id);
}

function applyRemoveFlow(state: WorkState, op: { id: unknown; force?: unknown }): void {
  const id = resolveTarget(state, op.id, "remove_tab.id");
  const flow = state.flows.find((node) => node.id === id && isFlowDefinition(node));
  if (!flow) {
    throw new McpError("ERR_CONFIG_REF_MISSING", `flow "${id}" not found`, { flow_id: id });
  }
  assertFlowInScope(state, id);
  const contained = state.flows.filter((node) => node.id !== id && node.z === id);
  const allInstances =
    flow.type === "subflow" ? state.flows.filter((node) => node.type === `subflow:${id}`) : [];
  const instances = allInstances.filter((node) => {
    const parent = flowOf(node);
    return parent !== undefined && flowInScope(state, parent);
  });
  const blockedInstances = allInstances.filter((node) => !instances.includes(node));
  if (blockedInstances.length > 0) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      `flow "${id}" has subflow instances on out-of-scope flows: ${blockedInstances
        .map((node) => `${node.id} (${String(node.z)})`)
        .join(", ")}; widen draft flow_ids to remove it`,
      {
        flow_id: id,
        blocking_ids: blockedInstances.map((node) => node.id),
        out_of_scope_z: [...new Set(blockedInstances.map((node) => String(node.z)))],
      },
    );
  }
  if ((contained.length > 0 || instances.length > 0) && op.force !== true) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      `flow "${id}" is not empty (${contained.length} nodes, ${instances.length} instances); pass force: true to remove it`,
      { flow_id: id, nodes: contained.length, instances: instances.length },
    );
  }
  const removed = new Set<string>([id, ...contained.map((n) => n.id), ...instances.map((n) => n.id)]);
  state.flows = state.flows.filter((node) => !removed.has(node.id));
  cleanupRemovedIds(state, removed);
  if (state.flowIds !== undefined) {
    state.flowIds = state.flowIds.filter((flowId) => flowId !== id);
  }
  for (const removedId of removed) touch(state, removedId);
}

function registerNewFlowScope(state: WorkState, id: string): void {
  if (state.flowIds !== undefined && !state.flowIds.includes(id)) state.flowIds.push(id);
}

function assertConfigRef(state: WorkState, field: string, configType: string, value: unknown): void {
  const values = Array.isArray(value) ? value : [value];
  for (const entry of values) {
    if (typeof entry !== "string" || entry === "") {
      throw new McpError("ERR_CONFIG_REF_MISSING", `config reference "${field}" must be a node id`, {
        field,
        config_type: configType,
      });
    }
    const target = state.flows.find((node) => node.id === entry);
    if (!target || target.type !== configType) {
      throw new McpError(
        "ERR_CONFIG_REF_MISSING",
        `config reference "${field}" points at missing or wrong-type node "${entry}" (expected ${configType})`,
        { field, config_type: configType, id: entry },
      );
    }
  }
}

async function applyAddNode(state: WorkState, op: AddNodeOp, opIndex: number): Promise<void> {
  const type = requireNonEmptyString(op.type, "add_node.type");
  if (STRUCTURAL_TYPES.has(type) || type.startsWith("subflow:")) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      `add_node: type "${type}" must be added with its dedicated op`,
      {
        type,
      },
    );
  }
  const z = resolveTarget(state, op.z, "add_node.z");
  requireFlow(state, z);
  assertFlowInScope(state, z);

  const schema = await state.schemas.get(type);
  if (!schema) {
    throw new McpError(
      "ERR_UNKNOWN_NODE_TYPE",
      `unknown node type "${type}": not present in the live palette`,
      {
        type,
      },
    );
  }

  const id = allocateId(state, { ref: op.ref, id: op.id }, opIndex, "node");
  assertUniqueId(state, id);

  const extras: Record<string, unknown> = {};
  // Nested `fields` carries node properties that collide with op keys (e.g. trigger `op`).
  if (op.fields !== undefined) {
    const nested = structuredClone(requireObject(op.fields, "add_node.fields"));
    for (const [key, value] of Object.entries(nested)) {
      if (value !== undefined && !["id", "z", "type"].includes(key)) extras[key] = value;
    }
  }
  for (const [key, value] of Object.entries(op)) {
    if (RESERVED_ADD_KEYS.has(key) || value === undefined) continue;
    extras[key] = value;
  }
  const hasCredentials = Object.hasOwn(extras, "credentials");
  let credentials: unknown;
  if (hasCredentials) {
    credentials = extras.credentials;
    assertCredentialsSafe(credentials, "credentials");
    delete extras.credentials;
  }

  const node: NodeRedNode = { id, type, z };
  for (const [key, field] of Object.entries(schema.defaults)) {
    if (NODE_CORE_KEYS.has(key)) continue;
    if (field.type === "expression" || field.type === "config") continue;
    node[key] = structuredClone(field.value);
  }
  const resolvedExtras = state.scope.resolveDeep(extras) as Record<string, unknown>;
  for (const [key, value] of Object.entries(resolvedExtras)) node[key] = value;
  if (hasCredentials) node.credentials = credentials;

  const missingRequired: string[] = [];
  for (const [key, field] of Object.entries(schema.defaults)) {
    // Omitting an unresolved default can break the node: without its schema `version` a
    // Home Assistant node is migrated as a legacy one and loses fields.
    if (!field.required && !field.unresolved) continue;
    // An explicit null is a deliberate choice for an unresolved default, never for a required field.
    if (node[key] === undefined || (field.required && node[key] === null)) missingRequired.push(key);
  }
  if (missingRequired.length > 0) {
    throw new McpError(
      "ERR_SCHEMA_VALIDATION",
      `add_node(${type}): missing required field(s): ${missingRequired.join(", ")}`,
      { type, fields: missingRequired },
    );
  }

  for (const [key, field] of Object.entries(schema.defaults)) {
    if (field.type !== "config" || !field.config_type) continue;
    const value = node[key];
    if (value === undefined || value === null || value === "") continue;
    assertConfigRef(state, key, field.config_type, value);
  }

  if (node.wires === undefined) {
    const outputCount =
      typeof node.outputs === "number" && Number.isFinite(node.outputs)
        ? Math.max(0, Math.floor(node.outputs))
        : schema.outputs.dynamic
          ? Math.max(0, Math.floor(schema.outputs.min))
          : Math.max(0, Math.floor(schema.outputs.count));
    node.wires = Array.from({ length: outputCount }, () => []);
  } else if (!Array.isArray(node.wires)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `add_node: wires must be an array`, { type });
  }

  state.flows.push(node);
  touch(state, id);
}

function applyUpdateNode(state: WorkState, op: UpdateNodeOp): void {
  const id = resolveTarget(state, op.id, "update_node.id");
  const node = requireNode(state, id, "update_node");
  if (node.type === "tab" || node.type === "subflow") {
    throw new McpError("ERR_SCHEMA_VALIDATION", `update_node: use update_tab/update_subflow for "${id}"`, {
      id,
    });
  }
  const parentFlow = flowOf(node);
  if (parentFlow !== undefined) assertFlowInScope(state, parentFlow);
  const incoming = validateFieldsInput(op.fields);
  if (Object.hasOwn(incoming, "id")) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "update_node: id cannot be changed", { id });
  }
  if (Object.hasOwn(incoming, "type") && incoming.type !== node.type) {
    const code = isConfigNode(node) ? "ERR_CREDENTIAL_RISK" : "ERR_SCHEMA_VALIDATION";
    throw new McpError(code, `update_node: type of node "${id}" cannot be changed`, {
      id,
      from: node.type,
      to: incoming.type,
    });
  }
  delete incoming.type;
  let credentials: unknown;
  const hasCredentials = Object.hasOwn(incoming, "credentials");
  if (hasCredentials) {
    credentials = incoming.credentials;
    assertCredentialsSafe(credentials, "credentials");
    delete incoming.credentials;
  }
  const resolved = state.scope.resolveDeep(incoming) as Record<string, unknown>;
  if (Object.hasOwn(resolved, "z")) {
    if (isConfigNode(node)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `update_node: config node "${id}" cannot be given a z`, {
        id,
      });
    }
    const nextZ = requireNonEmptyString(
      resolveTarget(state, resolved.z, "update_node.fields.z"),
      "update_node.fields.z",
    );
    requireFlow(state, nextZ);
    assertFlowInScope(state, nextZ);
  }
  deepMerge(node as Record<string, unknown>, resolved);
  if (hasCredentials) {
    const existing = isPlainRecord(node.credentials) ? structuredClone(node.credentials) : {};
    deepMerge(existing, credentials as Record<string, unknown>);
    node.credentials = existing;
  }
  touch(state, id);
}

function applyRemoveNode(state: WorkState, op: RemoveNodeOp): void {
  const id = resolveTarget(state, op.id, "remove_node.id");
  const node = requireNode(state, id, "remove_node");
  if (node.type === "tab" || node.type === "subflow") {
    throw new McpError("ERR_SCHEMA_VALIDATION", `remove_node: use remove_tab for flow "${id}"`, { id });
  }
  const parentFlow = flowOf(node);
  if (parentFlow !== undefined) assertFlowInScope(state, parentFlow);

  if (isConfigNode(node)) {
    const referencedBy = referencingNodes(state, node);
    if (referencedBy.length > 0) {
      if (!tierAllows(state.callerTier, "admin")) {
        throw new McpError(
          "ERR_TIER_FORBIDDEN",
          `remove_node: config node "${id}" is still referenced; removal requires tier "admin" and force: true`,
          { id, required_tier: "admin", caller_tier: state.callerTier, referenced_by: referencedBy },
        );
      }
      if (op.force !== true) {
        throw new McpError(
          "ERR_CREDENTIAL_RISK",
          `remove_node: config node "${id}" is still referenced by ${referencedBy.join(", ")}; pass force: true`,
          { id, referenced_by: referencedBy },
        );
      }
    }
  }

  const removed = new Set<string>([id]);
  state.flows = state.flows.filter((candidate) => candidate.id !== id);
  cleanupRemovedIds(state, removed);
  touch(state, id);
}

async function effectiveOutputs(state: WorkState, node: NodeRedNode): Promise<number | undefined> {
  // switch computes its output count from rules when present; node.outputs is the fallback.
  if (node.type === "switch" && Array.isArray(node.rules) && node.rules.length > 0) {
    return Math.floor(node.rules.length);
  }
  if (typeof node.outputs === "number" && Number.isFinite(node.outputs) && node.outputs >= 0) {
    return Math.floor(node.outputs);
  }
  const schema = await state.schemas.get(node.type);
  if (schema) {
    return schema.outputs.dynamic
      ? Math.max(0, Math.floor(schema.outputs.min))
      : Math.max(0, Math.floor(schema.outputs.count));
  }
  if (Array.isArray(node.wires)) return node.wires.length;
  return undefined;
}

function requireWireEndpoint(state: WorkState, id: string, role: string): NodeRedNode {
  const node = requireNode(state, id, `wire.${role}`);
  if (isStructural(node)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", `wire: ${role} node "${id}" cannot be wired`, { id });
  }
  if (typeof node.z !== "string" || node.z === "") {
    throw new McpError("ERR_SCHEMA_VALIDATION", `wire: ${role} node "${id}" has no parent tab`, { id });
  }
  return node;
}

async function validateWire(
  state: WorkState,
  fromInput: unknown,
  portInput: unknown,
  toInput: unknown,
): Promise<{ from: NodeRedNode; to: NodeRedNode; port: number }> {
  const fromId = resolveTarget(state, fromInput, "wire.from");
  const toId = resolveTarget(state, toInput, "wire.to");
  const from = requireWireEndpoint(state, fromId, "from");
  const to = requireWireEndpoint(state, toId, "to");
  assertFlowInScope(state, from.z as string);
  assertFlowInScope(state, to.z as string);
  if (from.z !== to.z) {
    throw new McpError(
      "ERR_CROSS_TAB_WIRE",
      `wire: "${fromId}" (${String(from.z)}) and "${toId}" (${String(to.z)}) are on different tabs`,
      {
        from: fromId,
        to: toId,
        from_z: from.z,
        to_z: to.z,
      },
    );
  }
  const port = portInput === undefined ? 0 : portInput;
  if (typeof port !== "number" || !Number.isInteger(port)) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "wire.port must be an integer", { port: portInput });
  }
  if (port < 0) {
    throw new McpError("ERR_WIRE_PORT_OOB", `wire: port ${port} is negative`, { from: fromId, port });
  }
  const outputs = await effectiveOutputs(state, from);
  if (outputs !== undefined && port >= outputs) {
    throw new McpError(
      "ERR_WIRE_PORT_OOB",
      `wire: port ${port} is out of range for "${fromId}" (effective outputs: ${outputs})`,
      { from: fromId, port, effective_outputs: outputs },
    );
  }
  return { from, to, port };
}

async function applyWire(state: WorkState, op: WireOp): Promise<void> {
  const { from, to, port } = await validateWire(state, op.from, op.port, op.to);
  const wires = Array.isArray(from.wires) ? (from.wires as unknown[]) : (from.wires = []);
  while (wires.length <= port) wires.push([]);
  if (!Array.isArray(wires[port])) wires[port] = [];
  const targets = wires[port] as unknown[];
  if (!targets.includes(to.id)) targets.push(to.id);
  touch(state, from.id);
}

async function applyUnwire(state: WorkState, op: UnwireOp): Promise<void> {
  const { from, to, port } = await validateWire(state, op.from, op.port, op.to);
  if (Array.isArray(from.wires)) {
    const wires = from.wires as unknown[];
    if (port < wires.length && Array.isArray(wires[port])) {
      wires[port] = (wires[port] as unknown[]).filter((target) => target !== to.id);
    }
  }
  touch(state, from.id);
}

function numericCoord(node: NodeRedNode, key: "x" | "y"): number {
  const value = node[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function applyCreateGroup(state: WorkState, op: CreateGroupOp, opIndex: number): void {
  const z = resolveTarget(state, op.z, "create_group.z");
  requireFlow(state, z);
  assertFlowInScope(state, z);
  const name = requireNonEmptyString(op.name, "create_group.name");
  if (!Array.isArray(op.nodes) || op.nodes.length === 0) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "create_group.nodes must contain at least one node", {});
  }
  const memberIds: string[] = [];
  for (const memberInput of op.nodes) {
    const memberId = resolveTarget(state, memberInput, "create_group.nodes");
    if (memberIds.includes(memberId)) continue;
    const member = requireNode(state, memberId, "create_group");
    if (isStructural(member)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `create_group: node "${memberId}" cannot be grouped`, {
        id: memberId,
      });
    }
    if (member.z !== z) {
      throw new McpError("ERR_SCHEMA_VALIDATION", `create_group: node "${memberId}" is not on tab "${z}"`, {
        id: memberId,
        z: member.z,
        expected_z: z,
      });
    }
    memberIds.push(memberId);
  }
  const id = allocateId(state, { ref: op.ref, id: op.id }, opIndex, "group");
  assertUniqueId(state, id);

  const members = memberIds
    .map((memberId) => state.flows.find((node) => node.id === memberId))
    .filter((node): node is NodeRedNode => node !== undefined);
  const xs = members.map((node) => numericCoord(node, "x"));
  const ys = members.map((node) => numericCoord(node, "y"));
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const group: NodeRedNode = {
    id,
    type: "group",
    name,
    z,
    nodes: memberIds,
    x: Math.round(minX - GROUP_PAD),
    y: Math.round(minY - GROUP_PAD),
    w: Math.round(maxX - minX + NODE_WIDTH + 2 * GROUP_PAD),
    h: Math.round(maxY - minY + NODE_HEIGHT + 2 * GROUP_PAD),
  };
  state.flows.push(group);
  touch(state, id);
}

function applyAddComment(state: WorkState, op: AddCommentOp, opIndex: number): void {
  const z = resolveTarget(state, op.z, "add_comment.z");
  requireFlow(state, z);
  assertFlowInScope(state, z);
  const name = op.name === undefined ? "" : typeof op.name === "string" ? op.name : null;
  const info = op.info === undefined ? "" : typeof op.info === "string" ? op.info : null;
  if (name === null || info === null) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "add_comment: name and info must be strings", {});
  }
  const id = allocateId(state, { ref: op.ref, id: op.id }, opIndex, "comment");
  assertUniqueId(state, id);
  const comment: NodeRedNode = { id, type: "comment", name, info, z, wires: [] };
  if (op.x !== undefined) {
    if (typeof op.x !== "number" || !Number.isFinite(op.x)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", "add_comment.x must be a finite number", {});
    }
    comment.x = op.x;
  }
  if (op.y !== undefined) {
    if (typeof op.y !== "number" || !Number.isFinite(op.y)) {
      throw new McpError("ERR_SCHEMA_VALIDATION", "add_comment.y must be a finite number", {});
    }
    comment.y = op.y;
  }
  state.flows.push(comment);
  touch(state, id);
}

function applySetDisabled(state: WorkState, op: SetDisabledOp): void {
  const id = resolveTarget(state, op.id, "set_disabled.id");
  if (typeof op.disabled !== "boolean") {
    throw new McpError("ERR_SCHEMA_VALIDATION", "set_disabled.disabled must be a boolean", { id });
  }
  const node = requireNode(state, id, "set_disabled");
  if (isFlowDefinition(node)) {
    assertFlowInScope(state, id);
    syncDisabled(node, op.disabled);
  } else {
    const parentFlow = flowOf(node);
    if (parentFlow !== undefined) assertFlowInScope(state, parentFlow);
    node.d = op.disabled;
  }
  touch(state, id);
}

async function applyOp(state: WorkState, rawOp: unknown, opIndex: number): Promise<void> {
  if (!isPlainRecord(rawOp) || typeof rawOp.op !== "string") {
    throw new McpError("ERR_SCHEMA_VALIDATION", "patch op must be an object with an op name", {});
  }
  const op = rawOp as unknown as PatchOp;
  switch (op.op) {
    case "add_tab": {
      const label = requireNonEmptyString(op.label, "add_tab.label");
      const id = allocateId(state, { ref: op.ref, id: op.id }, opIndex, "tab");
      assertUniqueId(state, id);
      const tab: NodeRedNode = { id, type: "tab", label, d: true, disabled: true };
      if (op.info !== undefined) {
        if (typeof op.info !== "string") {
          throw new McpError("ERR_SCHEMA_VALIDATION", "add_tab.info must be a string", { id });
        }
        tab.info = op.info;
      }
      state.flows.push(tab);
      registerNewFlowScope(state, id);
      touch(state, id);
      return;
    }
    case "update_tab":
      applyUpdateFlow(state, op, "tab", "update_tab");
      return;
    case "remove_tab":
      applyRemoveFlow(state, op);
      return;
    case "add_subflow": {
      const name = requireNonEmptyString(op.name, "add_subflow.name");
      const id = allocateId(state, { ref: op.ref, id: op.id }, opIndex, "subflow");
      assertUniqueId(state, id);
      const subflow: NodeRedNode = {
        id,
        type: "subflow",
        name,
        info: op.info ?? "",
        category: op.category ?? "",
        in: structuredClone(op.in ?? []),
        out: structuredClone(op.out ?? []),
        env: structuredClone(op.env ?? []),
        d: true,
        disabled: true,
      };
      state.flows.push(subflow);
      registerNewFlowScope(state, id);
      touch(state, id);
      return;
    }
    case "update_subflow":
      applyUpdateFlow(state, op, "subflow", "update_subflow");
      return;
    case "add_node":
      await applyAddNode(state, op, opIndex);
      return;
    case "update_node":
      applyUpdateNode(state, op);
      return;
    case "remove_node":
      applyRemoveNode(state, op);
      return;
    case "wire":
      await applyWire(state, op);
      return;
    case "unwire":
      await applyUnwire(state, op);
      return;
    case "create_group":
      applyCreateGroup(state, op, opIndex);
      return;
    case "add_comment":
      applyAddComment(state, op, opIndex);
      return;
    case "set_disabled":
      applySetDisabled(state, op);
      return;
    default: {
      const unknownOp: never = op;
      throw new McpError(
        "ERR_SCHEMA_VALIDATION",
        `unknown patch op: ${String((unknownOp as { op?: unknown }).op)}`,
        {},
      );
    }
  }
}

function withOpIndex(error: unknown, opIndex: number): unknown {
  if (error instanceof McpError) {
    return new McpError(error.code, `op[${opIndex}] failed: ${error.message}`, {
      ...(error.details ?? {}),
      op_index: opIndex,
    });
  }
  return error;
}

/** Applies a batch atomically to a copy; never mutates the supplied draft. */
export async function applyPatchOps(
  draft: Draft,
  ops: PatchOp[],
  options: ApplyPatchOptions = {},
): Promise<ApplyPatchResult> {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new McpError("ERR_SCHEMA_VALIDATION", "ops must contain at least one op", {});
  }
  const state: WorkState = {
    draftId: draft.draft_id,
    flows: structuredClone(draft.flows),
    ...(draft.flow_ids !== undefined ? { flowIds: [...draft.flow_ids] } : {}),
    scope: new RefScope(draft.draft_id, draft.refs),
    schemas: options.schemas ?? NO_SCHEMAS,
    callerTier: options.callerTier ?? draft.owner.tier,
    touched: [],
  };
  for (let index = 0; index < ops.length; index += 1) {
    try {
      await applyOp(state, ops[index], index);
    } catch (error) {
      throw withOpIndex(error, index);
    }
  }
  return {
    flows: state.flows,
    refs: state.scope.snapshot(),
    ...(state.flowIds !== undefined ? { flowIds: state.flowIds } : {}),
    touched: state.touched,
    newRefs: state.scope.addedRefs(),
  };
}

function redactCredentialKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactCredentialKeys(item));
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "credentials") continue;
      copy[key] = redactCredentialKeys(entry);
    }
    return copy;
  }
  return value;
}

/** Applies a patch to a stored draft; persists only after every op succeeds. */
export async function draftPatch(deps: { store: DraftStore }, input: DraftPatchInput): Promise<PatchResult> {
  const draft = deps.store.get(input.draft_id, input.ownerClient);
  const result = await applyPatchOps(draft, input.ops, {
    ...(input.schemas !== undefined ? { schemas: input.schemas } : {}),
    callerTier: input.callerTier,
  });
  const seq = draft.seq + 1;
  const now = input.now ?? Date.now;
  const record: DraftOpRecord = {
    seq,
    tool: "draft_patch",
    at: new Date(now()).toISOString(),
    touched: result.touched,
    summary: `${input.ops.length} op(s) applied`,
    // Never persist credential values from an op payload; replay omits credentials and updates in place.
    ops: redactCredentialKeys(structuredClone(input.ops)) as PatchOp[],
  };
  const candidate: Draft = {
    ...draft,
    flows: result.flows,
    refs: result.refs,
    seq,
    ops: [...draft.ops, record],
  };
  if (result.flowIds !== undefined) candidate.flow_ids = result.flowIds;
  // Persist the candidate before swapping in-memory fields so an IO failure leaves the stored draft untouched.
  deps.store.save(candidate);
  draft.flows = candidate.flows;
  draft.refs = candidate.refs;
  draft.seq = candidate.seq;
  draft.ops = candidate.ops;
  if (result.flowIds !== undefined) draft.flow_ids = result.flowIds;
  return {
    draft_id: draft.draft_id,
    applied: input.ops.length,
    seq,
    touched: result.touched,
    refs: result.newRefs,
    draft: draftMetadata(draft),
  };
}
