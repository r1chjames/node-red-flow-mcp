import { describe, expect, it } from "vitest";
import {
  CommsAuthError,
  CommsClient,
  commsUrlFromBaseUrl,
  type CommsClock,
  type CommsSocket,
} from "../../src/comms/client.js";
import { startMockCommsServer, waitFor, type MockCommsServer } from "./helpers.js";

class FakeSocket implements CommsSocket {
  readonly sent: string[] = [];
  closed = false;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    void code;
    void reason;
    this.closed = true;
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  emitOpen(): void {
    this.emit("open", {});
  }

  emitMessage(data: unknown): void {
    this.emit("message", { data });
  }

  emitError(message?: string): void {
    this.emit("error", message === undefined ? {} : { message });
  }

  emitClose(code = 1006, reason = ""): void {
    this.emit("close", { code, reason });
  }
}

class FakeClock implements CommsClock {
  nowMs = 0;
  timers: Array<{ id: number; at: number; cb: () => void }> = [];
  readonly scheduledDelays: number[] = [];
  private seq = 0;

  now(): number {
    return this.nowMs;
  }

  setTimeout(cb: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.scheduledDelays.push(ms);
    this.timers.push({ id, at: this.nowMs + ms, cb });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = handle as number;
    this.timers = this.timers.filter((t) => t.id !== id);
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      let next: { id: number; at: number; cb: () => void } | undefined;
      for (const timer of this.timers) {
        if (timer.at > target) continue;
        if (next === undefined || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) {
          next = timer;
        }
      }
      if (next === undefined) break;
      const due = next;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.nowMs = due.at;
      due.cb();
    }
    this.nowMs = target;
  }
}

class FakeFactory {
  readonly sockets: FakeSocket[] = [];

  create = (url: string): FakeSocket => {
    const socket = new FakeSocket(url);
    this.sockets.push(socket);
    return socket;
  };
}

const noopLogger = (): void => {};

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("CommsClient against mock server", () => {
  it("completes handshake, subscribes, parses events and ignores malformed frames", async () => {
    let server: MockCommsServer | undefined;
    let client: CommsClient | undefined;
    try {
      server = await startMockCommsServer({ onMessage: () => {} });
      client = new CommsClient({
        url: server.url,
        token: "secret-token",
        backoff: { initialMs: 50, maxMs: 100, jitter: 0 },
        authTimeoutMs: 25,
        logger: noopLogger,
      });
      client.start();
      expect(await client.waitForConnected(2000)).toBe(true);

      await waitFor(() => server!.connections.length === 1);
      const conn = server.connections[0];
      await waitFor(() => conn.messages.length >= 4);
      expect(conn.messages).toEqual([
        { auth: "secret-token" },
        { subscribe: "debug/#" },
        { subscribe: "status/#" },
        { subscribe: "notification/#" },
      ]);

      conn.sendJson({
        topic: "debug/n1",
        data: { id: "n1", name: "Tank", msg: "hot", level: 1, z: "tab_1" },
      });
      conn.sendJson({
        topic: "status/n1",
        data: { id: "n1", z: "tab_1", status: { text: "connected", fill: "green", shape: "dot" } },
      });
      conn.sendJson({ topic: "notification/foo", data: { text: "hi" } });
      conn.sendText("not-json");
      conn.sendJson({ topic: "debug/n2", data: { id: "n2", msg: "ok" } });

      await waitFor(() => client!.buffer.stats().entries >= 4);
      const stats = client.buffer.stats();
      expect(stats.entries).toBe(4);
      expect(stats.categories.debug.entries).toBe(2);
      expect(stats.categories.status.entries).toBe(1);
      expect(stats.categories.notification.entries).toBe(1);
      expect(client.buffer.snapshot("debug").map((e) => e.topic)).toEqual(["debug/n1", "debug/n2"]);
      expect(client.buffer.snapshot("status").map((e) => e.topic)).toEqual(["status/n1"]);
      expect(client.buffer.snapshot("notification").map((e) => e.topic)).toEqual(["notification/foo"]);
      expect(client.malformedFrames).toBe(1);
      expect(client.stats().state).toBe("connected");
    } finally {
      client?.stop();
      await server?.close();
    }
  });

  it("reconnects after a socket drop and re-authenticates with subscriptions", async () => {
    let server: MockCommsServer | undefined;
    let client: CommsClient | undefined;
    try {
      server = await startMockCommsServer({ onMessage: () => {} });
      client = new CommsClient({
        url: server.url,
        token: "tok",
        backoff: { initialMs: 10, maxMs: 20, jitter: 0 },
        authTimeoutMs: 25,
        logger: noopLogger,
      });
      client.start();
      expect(await client.waitForConnected(2000)).toBe(true);
      await waitFor(() => server!.connections.length === 1);

      server.connections[0].destroy();
      await waitFor(() => server!.connections.length === 2);
      expect(await client.waitForConnected(2000)).toBe(true);

      const second = server.connections[1];
      await waitFor(() => second.messages.length >= 4);
      expect(second.messages).toEqual([
        { auth: "tok" },
        { subscribe: "debug/#" },
        { subscribe: "status/#" },
        { subscribe: "notification/#" },
      ]);
    } finally {
      client?.stop();
      await server?.close();
    }
  });
});

describe("CommsClient with fake socket", () => {
  it("sends no auth frame when no token is configured", () => {
    const factory = new FakeFactory();
    const client = new CommsClient({ url: "ws://test/comms", wsFactory: factory.create, logger: noopLogger });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      expect(socket.sent).toEqual([
        JSON.stringify({ subscribe: "debug/#" }),
        JSON.stringify({ subscribe: "status/#" }),
        JSON.stringify({ subscribe: "notification/#" }),
      ]);
      expect(socket.sent.some((frame) => frame.includes('"auth"'))).toBe(false);
    } finally {
      client.stop();
    }
  });

  it("counts malformed frames and accepts binary frames", async () => {
    const factory = new FakeFactory();
    const client = new CommsClient({ url: "ws://test/comms", wsFactory: factory.create, logger: noopLogger });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      socket.emitMessage("not json");
      socket.emitMessage(JSON.stringify([1, 2]));
      socket.emitMessage(JSON.stringify({ no: "topic" }));
      socket.emitMessage(JSON.stringify({ topic: "debug/x", data: "not-object" }));
      socket.emitMessage(new TextEncoder().encode(JSON.stringify({ topic: "debug/ok", data: { id: "ok" } })));
      await flush();

      expect(client.malformedFrames).toBe(4);
      expect(client.buffer.stats().entries).toBe(1);
      expect(client.buffer.snapshot("debug").map((e) => e.topic)).toEqual(["debug/ok"]);
    } finally {
      client.stop();
    }
  });

  it("waits for auth resolution before sending subscribes and before connected", async () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const client = new CommsClient({
      url: "ws://test/comms",
      token: "secret",
      wsFactory: factory.create,
      clock,
      authTimeoutMs: 50,
      logger: noopLogger,
    });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      expect(socket.sent).toEqual([JSON.stringify({ auth: "secret" })]);
      expect(client.state).toBe("connecting");

      let settled = false;
      const pending = client.waitForConnected(10).then((value) => {
        settled = true;
        return value;
      });
      await flush();
      expect(settled).toBe(false);
      expect(socket.sent).toHaveLength(1);

      socket.emitMessage(JSON.stringify({ auth: "ok" }));
      expect(await pending).toBe(true);
      expect(settled).toBe(true);
      expect(client.state).toBe("connected");
      expect(socket.sent).toEqual([
        JSON.stringify({ auth: "secret" }),
        JSON.stringify({ subscribe: "debug/#" }),
        JSON.stringify({ subscribe: "status/#" }),
        JSON.stringify({ subscribe: "notification/#" }),
      ]);
    } finally {
      client.stop();
    }
  });

  it("subscribes after the auth grace timeout when the server sends no ack", () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const client = new CommsClient({
      url: "ws://test/comms",
      token: "secret",
      wsFactory: factory.create,
      clock,
      authTimeoutMs: 50,
      logger: noopLogger,
    });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      expect(socket.sent).toHaveLength(1);
      expect(client.state).toBe("connecting");
      clock.advance(49);
      expect(socket.sent).toHaveLength(1);
      expect(client.state).toBe("connecting");
      clock.advance(1);
      expect(client.state).toBe("connected");
      expect(socket.sent).toEqual([
        JSON.stringify({ auth: "secret" }),
        JSON.stringify({ subscribe: "debug/#" }),
        JSON.stringify({ subscribe: "status/#" }),
        JSON.stringify({ subscribe: "notification/#" }),
      ]);
    } finally {
      client.stop();
    }
  });

  it("does not resolve waitForConnected when auth fails or closes during the handshake", async () => {
    const cases: Array<(socket: FakeSocket) => void> = [
      (socket) => socket.emitMessage(JSON.stringify({ auth: "fail" })),
      (socket) => socket.emitClose(4003, "Invalid token"),
    ];
    for (const trigger of cases) {
      const factory = new FakeFactory();
      const clock = new FakeClock();
      const client = new CommsClient({
        url: "ws://test/comms",
        token: "bad",
        wsFactory: factory.create,
        clock,
        authTimeoutMs: 50,
        logger: noopLogger,
      });
      try {
        client.start();
        const socket = factory.sockets[0];
        socket.emitOpen();
        const pending = client.waitForConnected(10);
        trigger(socket);
        expect(await pending).toBe(false);
        expect(client.state).toBe("auth_failed");
        expect(client.authError).toBeInstanceOf(CommsAuthError);
        expect(socket.sent).toEqual([JSON.stringify({ auth: "bad" })]);
        expect(clock.timers).toHaveLength(0);
        clock.advance(60000);
        expect(factory.sockets).toHaveLength(1);
      } finally {
        client.stop();
      }
    }
  });

  it("reconnects with exponential backoff capped at maxMs and resets on open", () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const client = new CommsClient({
      url: "ws://test/comms",
      wsFactory: factory.create,
      clock,
      random: () => 0.5,
      backoff: { initialMs: 100, maxMs: 400, factor: 2, jitter: 0 },
      logger: noopLogger,
    });
    try {
      client.start();
      expect(factory.sockets).toHaveLength(1);
      expect(client.state).toBe("connecting");

      factory.sockets[0].emitOpen();
      expect(client.state).toBe("connected");
      expect(factory.sockets[0].sent.length).toBeGreaterThan(0);

      const delays: number[] = [];
      factory.sockets[0].emitClose(1006, "");
      expect(client.state).toBe("reconnecting");
      expect(client.lastReconnectDelayMs).toBe(100);
      delays.push(client.lastReconnectDelayMs!);
      expect(clock.timers).toHaveLength(1);
      expect(clock.timers[0].at).toBe(100);

      clock.advance(99);
      expect(factory.sockets).toHaveLength(1);
      clock.advance(1);
      expect(factory.sockets).toHaveLength(2);
      expect(client.state).toBe("reconnecting");

      factory.sockets[1].emitClose(1006, "");
      delays.push(client.lastReconnectDelayMs!);
      expect(clock.timers[0].at).toBe(100 + 200);
      clock.advance(200);
      expect(factory.sockets).toHaveLength(3);

      factory.sockets[2].emitClose(1006, "");
      delays.push(client.lastReconnectDelayMs!);
      clock.advance(400);
      expect(factory.sockets).toHaveLength(4);

      factory.sockets[3].emitClose(1006, "");
      delays.push(client.lastReconnectDelayMs!);
      expect(clock.timers[0].at).toBe(clock.now() + 400);
      clock.advance(10000);
      expect(factory.sockets.length).toBeLessThanOrEqual(5);
      expect(factory.sockets).toHaveLength(5);
      expect(delays).toEqual([100, 200, 400, 400]);
      expect(client.stats().lastReconnectDelayMs).toBe(400);

      const last = factory.sockets[factory.sockets.length - 1];
      last.emitOpen();
      expect(client.state).toBe("connected");
      expect(client.reconnectAttempt).toBe(0);

      last.emitClose(1006, "");
      expect(client.lastReconnectDelayMs).toBe(100);
      expect(clock.timers).toHaveLength(1);
    } finally {
      client.stop();
    }
    expect(clock.timers).toHaveLength(0);
  });

  it("enters auth_failed on an auth failure frame and does not reconnect", () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const logs: string[] = [];
    const client = new CommsClient({
      url: "ws://test/comms",
      token: "bad",
      wsFactory: factory.create,
      clock,
      logger: (message) => logs.push(message),
    });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      expect(socket.sent).toContain(JSON.stringify({ auth: "bad" }));

      socket.emitMessage(JSON.stringify({ auth: "fail" }));
      expect(client.state).toBe("auth_failed");
      expect(client.authError).toBeInstanceOf(CommsAuthError);
      expect(client.lastError).toBe(client.authError);
      expect(socket.closed).toBe(true);
      expect(logs).toHaveLength(1);
      expect(clock.timers).toHaveLength(0);

      clock.advance(60000);
      expect(factory.sockets).toHaveLength(1);

      client.stop();
      expect(client.state).toBe("stopped");
      expect(factory.sockets).toHaveLength(1);
    } finally {
      client.stop();
    }
  });

  it("enters auth_failed on auth close codes and auth reasons without reconnecting", () => {
    const cases: Array<[number, string]> = [
      [4003, "Invalid token"],
      [1008, "authentication required"],
    ];
    for (const [code, reason] of cases) {
      const factory = new FakeFactory();
      const clock = new FakeClock();
      const client = new CommsClient({
        url: "ws://test/comms",
        wsFactory: factory.create,
        clock,
        logger: noopLogger,
      });
      try {
        client.start();
        const socket = factory.sockets[0];
        socket.emitOpen();
        socket.emitClose(code, reason);
        expect(client.state).toBe("auth_failed");
        expect(client.authError).toBeInstanceOf(CommsAuthError);
        expect(client.authError?.reason).toBe(reason);
        expect(clock.timers).toHaveLength(0);
        clock.advance(60000);
        expect(factory.sockets).toHaveLength(1);
      } finally {
        client.stop();
      }
    }
  });

  it("clamps jittered reconnect delay to maxMs", () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const client = new CommsClient({
      url: "ws://test/comms",
      wsFactory: factory.create,
      clock,
      random: () => 1,
      backoff: { initialMs: 100, maxMs: 400, factor: 2, jitter: 0.2 },
      logger: noopLogger,
    });
    try {
      client.start();
      factory.sockets[0].emitOpen();
      factory.sockets[0].emitClose(1006, "");
      expect(client.lastReconnectDelayMs).toBe(120);
      clock.advance(120);
      factory.sockets[1].emitClose(1006, "");
      expect(client.lastReconnectDelayMs).toBe(240);
      clock.advance(240);
      factory.sockets[2].emitClose(1006, "");
      expect(client.lastReconnectDelayMs).toBe(400);
      clock.advance(400);
      expect(factory.sockets).toHaveLength(4);
    } finally {
      client.stop();
    }
  });

  it("enters auth_failed on close 1008 when a token is configured", () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const client = new CommsClient({
      url: "ws://test/comms",
      token: "tok",
      wsFactory: factory.create,
      clock,
      authTimeoutMs: 250,
      logger: noopLogger,
    });
    try {
      client.start();
      factory.sockets[0].emitOpen();
      factory.sockets[0].emitClose(1008, "policy violation");
      expect(client.state).toBe("auth_failed");
      expect(client.authError).toBeInstanceOf(CommsAuthError);
      expect(clock.timers).toHaveLength(0);
      clock.advance(60000);
      expect(factory.sockets).toHaveLength(1);
    } finally {
      client.stop();
    }
  });

  it("stops cleanly while connected and while a reconnect timer is pending", () => {
    const factory = new FakeFactory();
    const clock = new FakeClock();
    const client = new CommsClient({
      url: "ws://test/comms",
      wsFactory: factory.create,
      clock,
      logger: noopLogger,
    });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      client.stop();
      expect(socket.closed).toBe(true);
      expect(client.state).toBe("stopped");
      expect(clock.timers).toHaveLength(0);
      clock.advance(10000);
      expect(factory.sockets).toHaveLength(1);
    } finally {
      client.stop();
    }

    const factory2 = new FakeFactory();
    const clock2 = new FakeClock();
    const client2 = new CommsClient({
      url: "ws://test/comms",
      wsFactory: factory2.create,
      clock: clock2,
      logger: noopLogger,
    });
    try {
      client2.start();
      factory2.sockets[0].emitOpen();
      factory2.sockets[0].emitClose(1006, "");
      expect(clock2.timers).toHaveLength(1);
      client2.stop();
      expect(clock2.timers).toHaveLength(0);
      clock2.advance(10000);
      expect(factory2.sockets).toHaveLength(1);
      expect(client2.state).toBe("stopped");
    } finally {
      client2.stop();
    }
  });

  it("keeps the buffer bounded under a 10k frame flood", async () => {
    const factory = new FakeFactory();
    const client = new CommsClient({
      url: "ws://test/comms",
      wsFactory: factory.create,
      bufferOptions: { maxEntriesPerCategory: 50, maxTotalBytes: 20_000 },
      logger: noopLogger,
    });
    try {
      client.start();
      const socket = factory.sockets[0];
      socket.emitOpen();
      const payload = "x".repeat(200);
      for (let i = 0; i < 10_000; i++) {
        socket.emitMessage(
          JSON.stringify({
            topic: `debug/n${i}`,
            data: { id: `n${i % 10}`, msg: payload, level: 3 },
          }),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      const stats = client.buffer.stats();
      expect(stats.entries).toBeLessThanOrEqual(50);
      expect(stats.bytes).toBeLessThanOrEqual(20_000);
      expect(stats.categories.debug.entries).toBeLessThanOrEqual(50);
      expect(stats.entries).toBeGreaterThan(0);
      expect(stats.dropped).toBe(10_000 - stats.entries);
      expect(client.malformedFrames).toBe(0);
    } finally {
      client.stop();
    }
  });
});

describe("commsUrlFromBaseUrl", () => {
  it("derives websocket comms URLs and drops query and hash", () => {
    expect(commsUrlFromBaseUrl("http://127.0.0.1:1880")).toBe("ws://127.0.0.1:1880/comms");
    expect(commsUrlFromBaseUrl("https://host/red/")).toBe("wss://host/red/comms");
    expect(commsUrlFromBaseUrl("ws://host:1880")).toBe("ws://host:1880/comms");
    expect(commsUrlFromBaseUrl("http://host:1880/red/?x=1#frag")).toBe("ws://host:1880/red/comms");
    expect(commsUrlFromBaseUrl("https://host/")).toBe("wss://host/comms");
  });
});
