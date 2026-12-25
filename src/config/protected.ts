import { readFileSync } from "node:fs";
import { NodeRedClient } from "../nodered/client.js";

export const PROTECTED_FLOWS_ENV = "NODE_RED_PROTECTED_FLOWS";
export const PROTECTED_FLOWS_FILE_ENV = "NODE_RED_PROTECTED_FLOWS_FILE";

const DEFAULT_NODERED_URL = "http://127.0.0.1:1880";

function entriesFromValue(value: unknown, source: string): string[] {
  const list: string[] = [];
  const push = (entry: unknown): void => {
    if (typeof entry !== "string") {
      throw new Error(`node-red-flow-mcp: ${source} entries must be strings`);
    }
    const trimmed = entry.trim();
    if (trimmed !== "" && !list.includes(trimmed)) list.push(trimmed);
  };
  if (Array.isArray(value)) {
    for (const entry of value) push(entry);
    return list;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as { ids?: unknown; labels?: unknown };
    const keys = Object.keys(record);
    for (const key of keys) {
      if (key !== "ids" && key !== "labels") {
        throw new Error(
          `node-red-flow-mcp: ${source} has unknown key "${key}"; expected only "ids" and/or "labels"`,
        );
      }
    }
    if (keys.length === 0) {
      throw new Error(`node-red-flow-mcp: ${source} must include an "ids" or "labels" array`);
    }
    for (const group of [record.ids, record.labels]) {
      if (group === undefined) continue;
      if (!Array.isArray(group)) {
        throw new Error(`node-red-flow-mcp: ${source} ids/labels must be arrays of strings`);
      }
      for (const entry of group) push(entry);
    }
    return list;
  }
  throw new Error(`node-red-flow-mcp: ${source} must be a JSON array or an {"ids": [], "labels": []} object`);
}

/**
 * Protected flow allowlist entries (tab ids and labels) from env:
 * NODE_RED_PROTECTED_FLOWS_FILE (JSON array or {"ids":[],"labels":[]}) wins over
 * NODE_RED_PROTECTED_FLOWS (comma-separated ids/labels). An unreadable or malformed
 * file throws: the allowlist fails closed instead of silently protecting nothing.
 */
export function protectedFlows(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const filePath = env[PROTECTED_FLOWS_FILE_ENV]?.trim();
  if (filePath) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`node-red-flow-mcp: cannot read ${PROTECTED_FLOWS_FILE_ENV} (${filePath}): ${detail}`, {
        cause: error,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `node-red-flow-mcp: ${PROTECTED_FLOWS_FILE_ENV} (${filePath}) is not valid JSON: ${detail}`,
        { cause: error },
      );
    }
    return new Set(entriesFromValue(parsed, `${PROTECTED_FLOWS_FILE_ENV} (${filePath})`));
  }
  const raw = env[PROTECTED_FLOWS_ENV] ?? "";
  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ""),
  );
}

function nodeLabel(node: { label?: unknown; name?: unknown }): string {
  return typeof node.label === "string" ? node.label : typeof node.name === "string" ? node.name : "";
}

export interface ProtectedFlowNodeLike {
  id: string;
  label?: unknown;
  name?: unknown;
  protected?: unknown;
}

/** True when a tab/subflow is flagged protected or its id/label is in the allowlist. */
export function isProtectedFlowNode(node: ProtectedFlowNodeLike, allowlist: Set<string>): boolean {
  if (node.protected === true) return true;
  if (allowlist.has(node.id)) return true;
  const label = nodeLabel(node);
  return label !== "" && allowlist.has(label);
}

/** True when any of the draft/live definitions of a flow is protected (either side counts). */
export function anyProtectedFlowNode(
  nodes: Array<ProtectedFlowNodeLike | undefined>,
  allowlist: Set<string>,
): boolean {
  return nodes.some((node) => node !== undefined && isProtectedFlowNode(node, allowlist));
}

export interface ProtectedFlowClient {
  getFlows(): Promise<{
    flows: Array<{ id: string; type: string; label?: unknown; name?: unknown }>;
  }>;
}

/**
 * Startup check: warns for every configured allowlist entry that matches no live tab
 * or subflow id/label (renamed or deleted protected tab). Returns the warnings.
 */
export async function checkProtectedFlows(
  client: ProtectedFlowClient,
  options: { env?: NodeJS.ProcessEnv; warn?: (message: string) => void } = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const allowlist = protectedFlows(env);
  if (allowlist.size === 0) return [];
  const warn = options.warn ?? ((message: string) => console.error(message));
  const { flows } = await client.getFlows();
  const tabs = flows.filter((node) => node.type === "tab" || node.type === "subflow");
  const ids = new Set(tabs.map((tab) => tab.id));
  const labels = new Set(tabs.map(nodeLabel));
  const warnings: string[] = [];
  for (const entry of allowlist) {
    if (ids.has(entry) || labels.has(entry)) continue;
    const message = `node-red-flow-mcp: configured protected flow "${entry}" matches no live tab or subflow id/label; fix or remove it (${PROTECTED_FLOWS_ENV} / ${PROTECTED_FLOWS_FILE_ENV})`;
    warnings.push(message);
    warn(message);
  }
  return warnings;
}

/**
 * Best-effort startup check wired into server startup. No-op without an allowlist;
 * warns when NODERED_TOKEN is missing instead of failing startup.
 */
export async function warnUnresolvedProtectedFlows(
  options: {
    env?: NodeJS.ProcessEnv;
    warn?: (message: string) => void;
    client?: ProtectedFlowClient;
  } = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((message: string) => console.error(message));
  if (protectedFlows(env).size === 0) return [];
  let client = options.client;
  if (!client) {
    const token = env.NODERED_TOKEN?.trim();
    if (!token) {
      warn("node-red-flow-mcp: protected-flow startup check skipped: NODERED_TOKEN is not configured");
      return [];
    }
    client = new NodeRedClient({ baseUrl: env.NODERED_URL?.trim() || DEFAULT_NODERED_URL, token });
  }
  return checkProtectedFlows(client, { env, warn });
}
