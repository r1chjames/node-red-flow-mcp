import { afterEach, describe, expect, it } from "vitest";
import { NodeRedClient } from "../../src/nodered/client.js";
import { clientFromEnv, connectionFromEnv } from "../../src/nodered/connection.js";
import { PasswordLogin } from "../../src/nodered/login.js";
import { startMockNodeRed, type MockNodeRed, type MockReply, type RecordedRequest } from "../mock-nodered.js";

const PASSWORD = "correct horse & battery";

let mock: MockNodeRed | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

/** Issues token-1, token-2, …; only the newest is accepted once `valid` is changed. */
async function start(login?: (req: RecordedRequest, n: number) => MockReply) {
  const state = { logins: 0, valid: "token-1" };
  mock = await startMockNodeRed((req) => {
    if (req.path === "/auth/token") {
      state.logins += 1;
      return (
        login?.(req, state.logins) ?? {
          body: { access_token: `token-${state.logins}`, expires_in: 100, token_type: "Bearer" },
        }
      );
    }
    return req.headers.authorization === `Bearer ${state.valid}`
      ? { body: { version: "5" } }
      : { status: 401, body: {} };
  });
  return { state, mock, baseUrl: mock.baseUrl };
}

describe("PasswordLogin", () => {
  it("logs in once for concurrent calls and sends the form Node-RED expects", async () => {
    const { state, mock, baseUrl } = await start();
    const login = new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD });
    expect(await Promise.all([login.get(), login.get()])).toEqual(["token-1", "token-1"]);
    expect(state.logins).toBe(1);
    const form = new URLSearchParams(String(mock.requests[0]?.body));
    expect(Object.fromEntries(form)).toEqual({
      client_id: "node-red-admin",
      grant_type: "password",
      scope: "",
      username: "admin",
      password: PASSWORD,
    });
  });

  it("renews before the token expires", async () => {
    const { baseUrl } = await start();
    let now = 0;
    const login = new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD, now: () => now });
    expect(await login.get()).toBe("token-1");
    now = 89_000;
    expect(await login.get()).toBe("token-1");
    now = 91_000;
    expect(await login.get()).toBe("token-2");
  });

  it("does not repeat a refused login until the cooldown ends, and never quotes the password", async () => {
    const { state, baseUrl } = await start((req) => ({ status: 403, body: { echo: req.body } }));
    let now = 0;
    const login = new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD, now: () => now });
    const first = await login.get().catch((error: Error) => error);
    expect(String(first)).toContain("NODERED_PASSWORD");
    expect(JSON.stringify(first) + String(first)).not.toContain("horse");
    await expect(login.get()).rejects.toThrow(/NODERED_PASSWORD/);
    expect(state.logins).toBe(1);
    now = 10 * 60_000;
    await expect(login.get()).rejects.toThrow();
    expect(state.logins).toBe(2);
  });

  it("handles 404 with a clear message and cooldown", async () => {
    const { state, baseUrl } = await start(() => ({ status: 404, body: {} }));
    let now = 0;
    const login = new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD, now: () => now });
    await expect(login.get()).rejects.toThrow(/remove NODERED_USERNAME and NODERED_PASSWORD/);
    await expect(login.get()).rejects.toThrow(/remove NODERED_USERNAME and NODERED_PASSWORD/);
    expect(state.logins).toBe(1);
    now = 10 * 60_000;
    await expect(login.get()).rejects.toThrow(/remove NODERED_USERNAME and NODERED_PASSWORD/);
    expect(state.logins).toBe(2);
  });

  it("never leaks the password or returned access token in error messages", async () => {
    const secretToken = "super-secret-access-token-xyz";
    const { baseUrl } = await start(() => ({
      status: 200,
      body: { access_token: secretToken, expires_in: 100, token_type: "Bearer" },
    }));
    const client = new NodeRedClient({
      baseUrl,
      token: new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD }),
    });
    const err = await client.getSettings().catch((error: Error) => error);
    const serialized = JSON.stringify(err) + String(err);
    expect(serialized).not.toContain("horse");
    expect(serialized).not.toContain(secretToken);
  });

  it("retries after an outage without a cooldown", async () => {
    const { baseUrl } = await start((_req, n) =>
      n === 1 ? { status: 503 } : { body: { access_token: "token-1" } },
    );
    const login = new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD });
    await expect(login.get()).rejects.toThrow(/unavailable/);
    expect(await login.get()).toBe("token-1");
  });
});

describe("NodeRedClient with a login", () => {
  it("logs in again once when Node-RED stops accepting the token", async () => {
    const { state, baseUrl } = await start();
    const client = new NodeRedClient({
      baseUrl,
      token: new PasswordLogin({ baseUrl, username: "admin", password: PASSWORD }),
    });
    await client.getSettings();
    state.valid = "token-2";
    await expect(client.getSettings()).resolves.toMatchObject({ version: "5" });
    expect(state.logins).toBe(2);

    state.valid = "never";
    await expect(client.getSettings()).rejects.toThrow(/401/);
    expect(state.logins).toBe(3);
  });
});

describe("connectionFromEnv", () => {
  it("shares one login between clients", async () => {
    const { state, baseUrl } = await start();
    const env = { NODERED_URL: baseUrl, NODERED_USERNAME: "admin", NODERED_PASSWORD: PASSWORD };
    await clientFromEnv(env).getSettings();
    await clientFromEnv(env).getSettings();
    expect(state.logins).toBe(1);
  });

  it("refuses half a login or two kinds of credentials", () => {
    expect(() => connectionFromEnv({ NODERED_USERNAME: "admin" })).toThrow(/set together/);
    expect(() => connectionFromEnv({ NODERED_PASSWORD: "x" })).toThrow(/set together/);
    expect(() =>
      connectionFromEnv({ NODERED_TOKEN: "t", NODERED_USERNAME: "admin", NODERED_PASSWORD: "x" }),
    ).toThrow(/not both/);
  });
});
