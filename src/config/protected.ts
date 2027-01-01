import { readFileSync } from "node:fs";
import { clientFromEnv } from "../nodered/connection.js";

export const PROTECTED_FLOWS_ENV = "NODE_RED_PROTECTED_FLOWS";
export const PROTECTED_FLOWS_FILE_ENV = "NODE_RED_PROTECTED_FLOWS_FILE";
/** Explicit `NODE_RED_PROTECTED_FLOWS` opt-out disabling protection. */
export const PROTECTED_FLOWS_OPT_OUT = "none";
/** Internal sentinel: no allowlist configured, so every flow is protected. */
export const ALL_FLOWS_PROTECTED = "*";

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
 * file throws. Fails closed: when no allowlist is configured (or it yields zero
 * entries), every flow is protected via ALL_FLOWS_PROTECTED. The inline value
 * `none` (NODE_RED_PROTECTED_FLOWS_OPT_OUT, not read from a file) explicitly
 * disables protection.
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
    const entries = entriesFromValue(parsed, `${PROTECTED_FLOWS_FILE_ENV} (${filePath})`);
    return entries.length === 0 ? new Set([ALL_FLOWS_PROTECTED]) : new Set(entries);
  }
  const raw = (env[PROTECTED_FLOWS_ENV] ?? "").trim();
  if (raw.toLowerCase() === PROTECTED_FLOWS_OPT_OUT) return new Set();
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return entries.length === 0 ? new Set([ALL_FLOWS_PROTECTED]) : new Set(entries);
}

/** What the operator can do about a protected-flow refusal when no approval backend is enabled. */
export function protectedFlowHint(allowlist: Set<string>): string {
  return allowlist.has(ALL_FLOWS_PROTECTED)
    ? `every flow is protected because ${PROTECTED_FLOWS_ENV} is not set. Ask the operator to set it to the flows that must never change, or to "${PROTECTED_FLOWS_OPT_OUT}"`
    : `protected flows cannot be changed here. Edit the flow in the Node-RED editor, or ask the operator to change ${PROTECTED_FLOWS_ENV}`;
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
  if (allowlist.has(ALL_FLOWS_PROTECTED)) return true;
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
  if (allowlist.size === 0 || allowlist.has(ALL_FLOWS_PROTECTED)) return [];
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
 * Best-effort startup check wired into server startup. Always logs the protected-flow status.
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
  const allowlist = protectedFlows(env);
  if (allowlist.size === 0) {
    const message =
      "node-red-flow-mcp: protected-flow protection disabled by explicit opt-out (NODE_RED_PROTECTED_FLOWS=none)";
    warn(message);
    return [message];
  }
  if (allowlist.has(ALL_FLOWS_PROTECTED)) {
    const message =
      "node-red-flow-mcp: no protected-flow allowlist configured (NODE_RED_PROTECTED_FLOWS / NODE_RED_PROTECTED_FLOWS_FILE); every flow is protected: draft_deploy, rollback and trigger_inject refuse with ERR_PROTECTED_FLOW; set NODE_RED_PROTECTED_FLOWS to the flows that must never change, or to none if there are none";
    warn(message);
    return [message];
  }
  const status = `node-red-flow-mcp: protected-flow allowlist configured (${allowlist.size} ${
    allowlist.size === 1 ? "entry" : "entries"
  })`;
  warn(status);
  const messages = [status];
  const client = options.client ?? clientFromEnv(env);
  messages.push(...(await checkProtectedFlows(client, { env, warn })));
  return messages;
}
