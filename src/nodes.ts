import type { NodeRedNode } from "./nodered/types.js";
import type { NodeSchemaLike } from "./validate/types.js";

/** Config node types recognised without a palette schema (Node-RED core configs). */
export const KNOWN_CONFIG_TYPES = new Set([
  "mqtt-broker",
  "tls-config",
  "server",
  "http-proxy",
  "http-in",
  "websocket-listener",
  "websocket-client",
  "dns",
  "ui-config",
]);

const STRUCTURAL_TYPES = new Set(["tab", "subflow", "group", "comment"]);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isStructuralNode(type: string): boolean {
  return STRUCTURAL_TYPES.has(type);
}

/**
 * One definition of a config node for tools, diffing, drafts and validation.
 * With a palette schema the validator trusts its category and the known core
 * config types; without one (draft store, export, inspect) a non-structural
 * node with no flow parent is config-like.
 */
export function isConfigNode(node: NodeRedNode, schema?: NodeSchemaLike): boolean {
  if (isStructuralNode(node.type) || node.type.startsWith("subflow:")) return false;
  if (schema !== undefined) return schema.category === "config" || KNOWN_CONFIG_TYPES.has(node.type);
  return typeof node.z !== "string" || node.z === "";
}

/** Node-RED writes a list of references as `type[]`, for example the `links` of link nodes. */
export function referencedType(configType: string): string {
  return configType.endsWith("[]") ? configType.slice(0, -2) : configType;
}
