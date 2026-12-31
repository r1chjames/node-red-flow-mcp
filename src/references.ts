import type { NodeRedNode } from "./nodered/types.js";

export const NON_REFERENCE_KEYS = new Set([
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

function referencesId(value: unknown, id: string, depth = 0): boolean {
  if (typeof value === "string") return value === id;
  if (Array.isArray(value)) return value.some((entry) => referencesId(entry, id, depth + 1));
  if (typeof value === "object" && value !== null) {
    const proto: unknown = Object.getPrototypeOf(value);
    if ((proto === Object.prototype || proto === null) && depth < 8) {
      return Object.values(value).some((entry) => referencesId(entry, id, depth + 1));
    }
  }
  return false;
}

export function nodeReferencesId(node: NodeRedNode, id: string): boolean {
  for (const [key, value] of Object.entries(node)) {
    if (NON_REFERENCE_KEYS.has(key)) continue;
    if (referencesId(value, id)) return true;
  }
  return false;
}
