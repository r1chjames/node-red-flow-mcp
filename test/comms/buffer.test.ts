import { describe, expect, it } from "vitest";
import { categoryForTopic, CommsRingBuffer, type CommsEvent } from "../../src/comms/buffer.js";

function bytesFor(topic: string, data: Record<string, unknown>): number {
  return Buffer.byteLength(topic, "utf8") + Buffer.byteLength(JSON.stringify(data), "utf8");
}

describe("categoryForTopic", () => {
  it("maps known topics and falls back to other", () => {
    expect(categoryForTopic("debug")).toBe("debug");
    expect(categoryForTopic("debug/foo")).toBe("debug");
    expect(categoryForTopic("status/x")).toBe("status");
    expect(categoryForTopic("notification/x")).toBe("notification");
    expect(categoryForTopic("")).toBe("other");
    expect(categoryForTopic("unknown")).toBe("other");
    expect(categoryForTopic("statusx")).toBe("other");
  });
});

describe("CommsRingBuffer options validation", () => {
  it("rejects invalid limits", () => {
    expect(() => new CommsRingBuffer({ maxEntriesPerCategory: 0 })).toThrow();
    expect(() => new CommsRingBuffer({ maxEntriesPerCategory: 1.5 })).toThrow();
    expect(() => new CommsRingBuffer({ maxTotalBytes: 0 })).toThrow();
    expect(() => new CommsRingBuffer({ maxTotalBytes: 1.5 })).toThrow();
  });
});

describe("per-category capacity eviction", () => {
  it("keeps the newest entries and counts drops and bytes", () => {
    const buffer = new CommsRingBuffer({ maxEntriesPerCategory: 3 });
    const expectedBytes: number[] = [];
    for (let id = 1; id <= 5; id++) {
      const data = { id };
      expectedBytes.push(bytesFor("debug", data));
      buffer.push("debug", "debug", data, id);
    }

    const events = buffer.snapshot("debug");
    expect(events.map((e) => e.data.id)).toEqual([3, 4, 5]);

    const stats = buffer.stats();
    expect(stats.entries).toBe(3);
    expect(stats.dropped).toBe(2);
    expect(stats.categories.debug.entries).toBe(3);
    expect(stats.categories.debug.dropped).toBe(2);
    expect(stats.categories.debug.bytes).toBe(expectedBytes[2] + expectedBytes[3] + expectedBytes[4]);
    expect(stats.bytes).toBe(stats.categories.debug.bytes);
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.bytes).toBe(events.reduce((sum, e) => sum + e.bytes, 0));
  });
});

describe("global total byte cap eviction", () => {
  it("evicts oldest events across categories to stay under the cap", () => {
    const payload = "x".repeat(100);
    const maxTotalBytes = 250;
    const buffer = new CommsRingBuffer({ maxEntriesPerCategory: 10, maxTotalBytes });
    const categories = ["debug", "status", "notification"] as const;
    const pushCount = 6;
    for (let i = 0; i < pushCount; i++) {
      const category = categories[i % categories.length];
      buffer.push(category, category, { msg: payload }, i);
      expect(buffer.stats().bytes).toBeLessThanOrEqual(maxTotalBytes);
    }

    const stats = buffer.stats();
    expect(stats.entries).toBe(2);
    expect(stats.bytes).toBeLessThanOrEqual(maxTotalBytes);
    expect(stats.dropped).toBe(pushCount - stats.entries);

    const events = buffer.snapshot();
    expect(events.map((e) => e.timestamp)).toEqual([4, 5]);
    expect(events[events.length - 1].timestamp).toBe(5);
    expect(events.some((e) => e.timestamp === 0)).toBe(false);

    const categoryDroppedSum =
      stats.categories.debug.dropped +
      stats.categories.status.dropped +
      stats.categories.notification.dropped +
      stats.categories.other.dropped;
    expect(categoryDroppedSum).toBe(stats.dropped);
  });
});

describe("oversized single event", () => {
  it("drops an event larger than maxTotalBytes", () => {
    const buffer = new CommsRingBuffer({ maxTotalBytes: 50 });
    buffer.push("debug", "debug/big", { msg: "x".repeat(100) }, 1);

    const stats = buffer.stats();
    expect(stats.entries).toBe(0);
    expect(stats.bytes).toBe(0);
    expect(stats.dropped).toBe(1);
    expect(stats.categories.debug.dropped).toBe(1);
    expect(buffer.snapshot()).toEqual([]);
  });

  it("handles circular data in byte accounting and snapshot cloning", () => {
    const data: Record<string, unknown> = { msg: "loop" };
    data.self = data;
    const buffer = new CommsRingBuffer({ maxTotalBytes: 1000 });
    buffer.push("debug", "debug", data, 1);

    const stats = buffer.stats();
    expect(stats.entries).toBe(1);
    expect(stats.categories.debug.bytes).toBeGreaterThan(
      Buffer.byteLength("debug", "utf8") + Buffer.byteLength("[object Object]", "utf8"),
    );
    expect(stats.bytes).toBe(stats.categories.debug.bytes);

    const snap = buffer.snapshot("debug");
    expect(snap[0].data).not.toBe(data);
    expect(snap[0].data.msg).toBe("loop");
    snap[0].data.msg = "mutated";
    expect(buffer.snapshot("debug")[0].data.msg).toBe("loop");
    const copy = snap[0].data;
    expect(copy.self).toBe(copy);
  });
});

describe("snapshot and clear", () => {
  it("returns events chronologically merged and filtered, and returns copies", () => {
    const buffer = new CommsRingBuffer({ maxEntriesPerCategory: 10 });
    buffer.push("debug", "debug/a", { n: 1 }, 10);
    buffer.push("status", "status/b", { n: 2 }, 20);
    buffer.push("debug", "debug/c", { n: 3 }, 5);
    buffer.push("notification", "notification/d", { n: 4 }, 30);

    const all = buffer.snapshot();
    expect(all.map((e) => e.topic)).toEqual(["debug/a", "status/b", "debug/c", "notification/d"]);

    const debugOnly = buffer.snapshot("debug");
    expect(debugOnly.map((e) => e.topic)).toEqual(["debug/a", "debug/c"]);

    const before = buffer.stats();
    all.pop();
    if (all.length > 0) {
      all[0].topic = "mutated";
      all[0].data.n = 999;
    }
    debugOnly[0].topic = "mutated";
    debugOnly[0].data.n = 999;
    const after = buffer.stats();
    expect(after).toEqual(before);
    expect(buffer.snapshot().map((e) => e.topic)).toEqual([
      "debug/a",
      "status/b",
      "debug/c",
      "notification/d",
    ]);
    expect(buffer.snapshot().map((e) => e.data.n)).toEqual([1, 2, 3, 4]);

    buffer.clear();
    const cleared = buffer.stats();
    expect(cleared.entries).toBe(0);
    expect(cleared.bytes).toBe(0);
    expect(cleared.dropped).toBe(0);
    expect(cleared.categories.debug).toEqual({ entries: 0, dropped: 0, bytes: 0 });
    expect(buffer.snapshot()).toEqual([]);
  });
});

describe("10k-event flood", () => {
  it("stays within limits and preserves newest events", () => {
    const maxEntriesPerCategory = 100;
    const maxTotalBytes = 50_000;
    const buffer = new CommsRingBuffer({ maxEntriesPerCategory, maxTotalBytes });

    for (let i = 0; i < 10_000; i++) {
      const msg = `message-${i}-${"y".repeat(200)}`;
      buffer.push("debug", "debug/flood", { msg }, i);
    }

    const stats = buffer.stats();
    expect(stats.entries).toBeLessThanOrEqual(maxEntriesPerCategory);
    expect(stats.bytes).toBeLessThanOrEqual(maxTotalBytes);
    expect(stats.categories.debug.entries).toBeLessThanOrEqual(maxEntriesPerCategory);
    expect(stats.dropped).toBe(10_000 - stats.entries);

    const events: CommsEvent[] = buffer.snapshot();
    expect(events).toHaveLength(stats.entries);

    const newestMsg = `message-9999-${"y".repeat(200)}`;
    const oldestMsg = `message-0-${"y".repeat(200)}`;
    expect(events.some((e) => e.data.msg === newestMsg)).toBe(true);
    expect(events.some((e) => e.data.msg === oldestMsg)).toBe(false);
  });
});

describe("sequence cursor and snapshotSince", () => {
  it("returns only events pushed after the cursor across per-category capacity eviction", () => {
    const buffer = new CommsRingBuffer({ maxEntriesPerCategory: 2, maxTotalBytes: 100_000 });
    for (let i = 0; i < 3; i++) buffer.push("debug", "debug/a", { i }, i);
    expect(buffer.stats().categories.debug.entries).toBe(2);
    const cursor = buffer.nextSeq();
    expect(buffer.snapshotSince(cursor)).toEqual([]);

    buffer.push("debug", "debug/a", { i: 3 }, 3);
    buffer.push("status", "status/b", { ok: true }, 4);
    const fresh = buffer.snapshotSince(cursor);
    expect(fresh.map((e) => e.topic)).toEqual(["debug/a", "status/b"]);
    expect(fresh.map((e) => e.data)).toEqual([{ i: 3 }, { ok: true }]);
  });

  it("returns only new events across total-bytes eviction and deep-clones them", () => {
    const buffer = new CommsRingBuffer({ maxEntriesPerCategory: 500, maxTotalBytes: 400 });
    for (let i = 0; i < 6; i++) buffer.push("debug", "debug/a", { msg: "x".repeat(80), i }, i);
    expect(buffer.stats().dropped).toBeGreaterThan(0);
    const cursor = buffer.nextSeq();
    buffer.push("debug", "debug/a", { msg: "x".repeat(80), i: 99 }, 99);

    const fresh = buffer.snapshotSince(cursor);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.data.i).toBe(99);
    fresh[0]!.data.i = 123;
    expect(buffer.snapshotSince(cursor)[0]?.data.i).toBe(99);
  });

  it("keeps cursors working across clear()", () => {
    const buffer = new CommsRingBuffer();
    buffer.push("debug", "debug/a", { i: 1 });
    buffer.push("debug", "debug/a", { i: 2 });
    const cursor = buffer.nextSeq();
    buffer.clear();
    expect(buffer.snapshot()).toEqual([]);
    expect(buffer.snapshotSince(cursor)).toEqual([]);
    buffer.push("debug", "debug/a", { i: 3 });
    expect(buffer.snapshotSince(cursor).map((e) => e.data.i)).toEqual([3]);
  });
});
