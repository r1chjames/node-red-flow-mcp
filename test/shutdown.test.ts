import { describe, expect, it } from "vitest";
import { CommsRingBuffer } from "../src/comms/buffer.js";
import type { CommsState } from "../src/comms/client.js";
import { watchCommsHealth } from "../src/deploy/health.js";
import { gracefulShutdown, ShutdownGate } from "../src/shutdown.js";
import type { CommsClientLike } from "../src/tools/comms.js";

describe("ShutdownGate", () => {
  it("tracks in-flight work and drains once it settles", async () => {
    const gate = new ShutdownGate();
    let release: () => void = () => {};
    const work = gate.track(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    expect(gate.activeCount).toBe(1);
    const drained = gate.drain(1000);
    gate.requestShutdown();
    release();
    expect(await work).toBeUndefined();
    expect(await drained).toBe(true);
    expect(gate.activeCount).toBe(0);
    expect(gate.shuttingDown).toBe(true);
  });

  it("reports a false drain when the grace period expires with work in flight", async () => {
    const gate = new ShutdownGate();
    void gate.track(new Promise<void>(() => {}));
    expect(await gate.drain(10)).toBe(false);
  });

  it("ends a sleep early with true once shutdown is requested", async () => {
    const gate = new ShutdownGate();
    const sleeping = gate.sleep(10_000);
    gate.requestShutdown();
    expect(await sleeping).toBe(true);
  });
});

describe("gracefulShutdown", () => {
  it("closes, drains in-flight work, cleans up then exits 0", async () => {
    const gate = new ShutdownGate();
    const order: string[] = [];
    let release: () => void = () => {};
    const work = gate.track(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const done = gracefulShutdown({
      gate,
      graceMs: 1000,
      close: () => {
        order.push("close");
        release();
      },
      cleanup: () => {
        order.push("cleanup");
      },
      exit: (code) => {
        order.push(`exit:${code}`);
      },
      log: () => {},
    });
    expect(await done).toBe(true);
    expect(await work).toBeUndefined();
    expect(gate.shuttingDown).toBe(true);
    expect(order).toEqual(["close", "cleanup", "exit:0"]);
  });

  it("still cleans up and exits 0 when the grace period expires with work running", async () => {
    const gate = new ShutdownGate();
    void gate.track(new Promise<void>(() => {}));
    const order: string[] = [];
    const drained = await gracefulShutdown({
      gate,
      graceMs: 10,
      cleanup: () => {
        order.push("cleanup");
      },
      exit: (code) => {
        order.push(`exit:${code}`);
      },
      log: () => {},
    });
    expect(drained).toBe(false);
    expect(order).toEqual(["cleanup", "exit:0"]);
  });
});

describe("post-deploy health watch on shutdown", () => {
  it("ends the watch early and reports it as skipped", async () => {
    const gate = new ShutdownGate();
    gate.requestShutdown();
    const comms: CommsClientLike = {
      buffer: new CommsRingBuffer(),
      state: "connected" as CommsState,
      start: () => {},
      stop: () => {},
      waitForConnected: async () => true,
    };
    const result = await watchCommsHealth({
      comms,
      cursor: 0,
      touched: new Set(["n1"]),
      windowMs: 30_000,
      now: () => 0,
      sleep: async () => {},
      onError: async () => {
        throw new Error("unexpected health error");
      },
      gate,
    });
    expect(result).toEqual({
      skipped: true,
      reason: "shutdown ended the health watch before the window completed",
    });
  });
});
