import { NodeRedClient } from "./client.js";

const DEFAULT_NODERED_URL = "http://127.0.0.1:1880";

export interface NodeRedConnection {
  baseUrl: string;
  /** Unset for a Node-RED without `adminAuth`. */
  token?: string;
}

export function connectionFromEnv(env: NodeJS.ProcessEnv = process.env): NodeRedConnection {
  const token = env.NODERED_TOKEN?.trim();
  return {
    baseUrl: env.NODERED_URL?.trim() || DEFAULT_NODERED_URL,
    ...(token ? { token } : {}),
  };
}

export function clientFromEnv(env: NodeJS.ProcessEnv = process.env): NodeRedClient {
  return new NodeRedClient(connectionFromEnv(env));
}
