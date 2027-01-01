import { UpstreamError } from "./client.js";

/** Supplies an access token that can change while the server runs. */
export interface TokenSource {
  get(): Promise<string>;
  /** Drops `token` if it is still the current one, so the next get() fetches another. */
  invalidate(token: string): void;
}

const LOGIN_TIMEOUT_MS = 30_000;
/** Node-RED locks a user out for 10 minutes after 5 failed logins, so do not keep trying a bad password. */
const REJECTED_COOLDOWN_MS = 10 * 60_000;
const PATH = "/auth/token";

export interface PasswordLoginOptions {
  baseUrl: string;
  username: string;
  password: string;
  now?: () => number;
}

export class PasswordLogin implements TokenSource {
  private readonly options: PasswordLoginOptions;
  private readonly now: () => number;
  private current?: { token: string; renewAt: number };
  private rejected?: { error: UpstreamError; until: number };
  private pending?: Promise<string>;

  constructor(options: PasswordLoginOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  async get(): Promise<string> {
    if (this.current && this.now() < this.current.renewAt) return this.current.token;
    if (this.rejected && this.now() < this.rejected.until) throw this.rejected.error;
    this.pending ??= this.login().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  invalidate(token: string): void {
    if (this.current?.token === token) this.current = undefined;
  }

  private async login(): Promise<string> {
    const { baseUrl, username, password } = this.options;
    const fail = (message: string, status?: number): UpstreamError =>
      new UpstreamError(message, { status, method: "POST", path: PATH });

    let response: Response;
    let text: string;
    try {
      response = await fetch(baseUrl.replace(/\/+$/, "") + PATH, {
        method: "POST",
        body: new URLSearchParams({
          client_id: "node-red-admin",
          grant_type: "password",
          scope: "", // everything this user may do
          username,
          password,
        }),
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw fail(`Node-RED upstream unavailable: login failed: ${detail}`);
    }

    // The reply body is never quoted: on success it holds the token.
    if (response.status >= 500) {
      throw fail(`Node-RED upstream unavailable: login returned ${response.status}`, response.status);
    }
    if (!response.ok) {
      const error = fail(
        response.status === 404
          ? "Node-RED has no username and password login; remove NODERED_USERNAME and NODERED_PASSWORD"
          : `Node-RED refused the login (${response.status}): check NODERED_USERNAME and NODERED_PASSWORD, then restart this server. It tries again after 10 minutes, because Node-RED locks out repeated failures`,
        response.status,
      );
      this.rejected = { error, until: this.now() + REJECTED_COOLDOWN_MS };
      throw error;
    }

    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      body = {};
    }
    const { access_token: token, expires_in: expiresIn } = body ?? {};
    if (typeof token !== "string" || token === "") {
      throw fail("Node-RED login succeeded but returned no access token", response.status);
    }
    const lifetimeMs =
      typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
        ? expiresIn * 1000
        : Infinity;
    this.current = { token, renewAt: this.now() + lifetimeMs * 0.9 };
    this.rejected = undefined;
    return token;
  }
}
