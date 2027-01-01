import { NodeRedClient } from "./client.js";
import { PasswordLogin, type TokenSource } from "./login.js";

const DEFAULT_NODERED_URL = "http://127.0.0.1:1880";

export interface NodeRedConnection {
  baseUrl: string;
  /** Unset for a Node-RED without `adminAuth`. */
  token?: string | TokenSource;
}

let sharedLogin: { key: string; login: PasswordLogin } | undefined;

/** One login per process: HTTP requests each build their own client, and must not each log in. */
function loginFor(baseUrl: string, username: string, password: string): PasswordLogin {
  const key = JSON.stringify([baseUrl, username, password]);
  if (sharedLogin?.key !== key) {
    sharedLogin = { key, login: new PasswordLogin({ baseUrl, username, password }) };
  }
  return sharedLogin.login;
}

export function connectionFromEnv(env: NodeJS.ProcessEnv = process.env): NodeRedConnection {
  const baseUrl = env.NODERED_URL?.trim() || DEFAULT_NODERED_URL;
  const token = env.NODERED_TOKEN?.trim();
  const username = env.NODERED_USERNAME?.trim();
  const password = env.NODERED_PASSWORD; // not trimmed: spaces can be part of it
  if (!username && !password) return token ? { baseUrl, token } : { baseUrl };
  if (token) {
    throw new Error(
      "node-red-flow-mcp: set NODERED_TOKEN, or NODERED_USERNAME and NODERED_PASSWORD, not both",
    );
  }
  if (!username || !password) {
    throw new Error("node-red-flow-mcp: NODERED_USERNAME and NODERED_PASSWORD must be set together");
  }
  return { baseUrl, token: loginFor(baseUrl, username, password) };
}

export function clientFromEnv(env: NodeJS.ProcessEnv = process.env): NodeRedClient {
  return new NodeRedClient(connectionFromEnv(env));
}
