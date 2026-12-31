import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { NodeSetInfo } from "../../src/nodered/types.js";
import {
  DEFAULT_PALETTE_TTL_MS,
  DEGRADED_PALETTE_TTL_MS,
  PaletteCache,
  type PaletteSource,
} from "../../src/palette/cache.js";

const html = readFileSync(new URL("../fixtures/palette/nodes.html", import.meta.url), "utf8");
const nodeSets = JSON.parse(
  readFileSync(new URL("../fixtures/palette/nodes-list.json", import.meta.url), "utf8"),
) as NodeSetInfo[];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class FakeSource implements PaletteSource {
  calls = 0;
  constructor(
    private readonly reply: () => {
      sets: Promise<NodeSetInfo[]> | NodeSetInfo[];
      html: Promise<string> | string;
    },
  ) {}

  async getNodes(): Promise<NodeSetInfo[]> {
    this.calls += 1;
    return this.reply().sets;
  }

  async getNodesHtml(): Promise<string> {
    return this.reply().html;
  }
}

describe("PaletteCache", () => {
  it("defaults to a five minute TTL", () => {
    expect(DEFAULT_PALETTE_TTL_MS).toBe(300_000);
  });

  it("serves cached schemas within the TTL and refreshes after it expires", async () => {
    let tick = 0;
    const source = new FakeSource(() => ({ sets: nodeSets, html }));
    const cache = new PaletteCache({ source, ttlMs: 1_000, now: () => tick });

    const first = await cache.list();
    expect(first.map((schema) => schema.type)).toContain("inject");
    expect(source.calls).toBe(1);
    await cache.get("inject");
    expect(source.calls).toBe(1);

    tick = 999;
    await cache.list();
    expect(source.calls).toBe(1);

    tick = 1_000;
    await cache.list();
    expect(source.calls).toBe(2);
  });

  it("refreshes after invalidate() before the TTL has elapsed", async () => {
    const source = new FakeSource(() => ({ sets: nodeSets, html }));
    const cache = new PaletteCache({ source, ttlMs: 60_000, now: () => 0 });

    await cache.list();
    expect(source.calls).toBe(1);
    cache.invalidate();
    await cache.list();
    expect(source.calls).toBe(2);
  });

  it("collapses concurrent refresh requests into one fetch", async () => {
    const sets = deferred<NodeSetInfo[]>();
    const page = deferred<string>();
    const source = new FakeSource(() => ({ sets: sets.promise, html: page.promise }));
    const cache = new PaletteCache({ source, ttlMs: 60_000, now: () => 0 });

    const pendingList = cache.list();
    const pendingGet = cache.get("inject");
    const pendingListAgain = cache.list();
    expect(source.calls).toBe(1);
    sets.resolve(nodeSets);
    page.resolve(html);

    const schemas = await pendingList;
    expect(schemas.map((schema) => schema.type)).toContain("switch");
    expect((await pendingGet)?.type).toBe("inject");
    expect(await pendingListAgain).toEqual(schemas);
    expect(source.calls).toBe(1);
  });

  it("serves the palette without runtime settings, but retries them soon", async () => {
    let tick = 0;
    let settingsCalls = 0;
    const source: PaletteSource = {
      getNodes: async () => nodeSets,
      getNodesHtml: async () => html,
      getSettings: async () => {
        settingsCalls += 1;
        throw new Error("forbidden");
      },
    };
    const cache = new PaletteCache({ source, now: () => tick });
    expect(await cache.get("inject")).toBeDefined();
    tick = DEGRADED_PALETTE_TTL_MS - 1;
    await cache.list();
    expect(settingsCalls).toBe(1);
    tick = DEGRADED_PALETTE_TTL_MS;
    await cache.list();
    expect(settingsCalls).toBe(2);
  });

  it("does not cache failures and retries on the next call", async () => {
    let fail = true;
    const source: PaletteSource = {
      async getNodes() {
        if (fail) throw new Error("upstream unavailable");
        return nodeSets;
      },
      async getNodesHtml() {
        return html;
      },
    };
    const cache = new PaletteCache({ source, ttlMs: 60_000, now: () => 0 });

    await expect(cache.list()).rejects.toThrow("upstream unavailable");
    fail = false;
    const schemas = await cache.list();
    expect(schemas.length).toBeGreaterThan(0);
  });

  it("does not repopulate the cache with a refresh that started before invalidate()", async () => {
    const sets = deferred<NodeSetInfo[]>();
    const page = deferred<string>();
    let fetches = 0;
    const source: PaletteSource = {
      async getNodes() {
        fetches += 1;
        if (fetches === 1) return sets.promise;
        return nodeSets;
      },
      async getNodesHtml() {
        return fetches === 1 ? page.promise : html;
      },
    };
    const cache = new PaletteCache({ source, ttlMs: 60_000, now: () => 0 });

    const stale = cache.list();
    cache.invalidate();
    sets.resolve(nodeSets);
    page.resolve(html);
    await stale;

    await cache.list();
    expect(fetches).toBe(2);
  });

  it("returns undefined for a type that is not installed", async () => {
    const source = new FakeSource(() => ({ sets: nodeSets, html }));
    const cache = new PaletteCache({ source });
    expect(await cache.get("does-not-exist")).toBeUndefined();
    expect((await cache.get("mqtt in"))?.module).toBe("node-red");
  });
});
