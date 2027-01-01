import type { NodeRedNode, NodeRedSettings, NodeSetInfo } from "../nodered/types.js";
import type { NodeSchemaLike } from "../validate/types.js";
import { extract } from "./extract-in-worker.js";
import type { NodeSchema } from "./extractor.js";

/** The Admin API calls the palette is built from. */
export interface PaletteSource {
  getNodes(): Promise<NodeSetInfo[]>;
  getNodesHtml(): Promise<string>;
  /** Without it, or when it fails, defaults read from runtime settings stay unresolved. */
  getSettings?(): Promise<NodeRedSettings>;
}

export interface PaletteCacheOptions {
  source: PaletteSource;
  /** Cache lifetime in ms; defaults to 5 minutes. */
  ttlMs?: number;
  /** Injectable clock (ms since epoch) for tests. */
  now?: () => number;
}

export const DEFAULT_PALETTE_TTL_MS = 5 * 60 * 1000;
/** Lifetime of a palette built without settings, so a brief outage does not linger. */
export const DEGRADED_PALETTE_TTL_MS = 10 * 1000;

interface CacheEntry {
  schemas: NodeSchema[];
  byType: Map<string, NodeSchema>;
  expiresAt: number;
}

/** TTL cache over the palette extractor with a single in-flight refresh. */
export class PaletteCache {
  private readonly source: PaletteSource;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private entry?: CacheEntry;
  private inflight?: Promise<CacheEntry>;
  private generation = 0;

  constructor(options: PaletteCacheOptions) {
    this.source = options.source;
    this.ttlMs = options.ttlMs ?? DEFAULT_PALETTE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  /** Every extracted schema, sorted by type. */
  async list(): Promise<NodeSchema[]> {
    return (await this.load()).schemas;
  }

  /** One schema by Node-RED type, or undefined when the type is not installed. */
  async get(type: string): Promise<NodeSchema | undefined> {
    return (await this.load()).byType.get(type);
  }

  /** Drops the cached palette and any refresh in flight. */
  invalidate(): void {
    this.generation += 1;
    this.entry = undefined;
    this.inflight = undefined;
  }

  private async load(): Promise<CacheEntry> {
    const current = this.entry;
    if (current && this.now() < current.expiresAt) return current;
    if (this.inflight) return this.inflight;

    const generation = this.generation;
    const promise = (async () => {
      let ttlMs = this.ttlMs;
      const [nodeSets, html, settings] = await Promise.all([
        this.source.getNodes(),
        this.source.getNodesHtml(),
        // Few types need settings, so losing them must not take down the whole palette.
        this.source.getSettings?.().catch(() => {
          ttlMs = Math.min(ttlMs, DEGRADED_PALETTE_TTL_MS);
          return undefined;
        }),
      ]);
      const schemas = await extract({ html, nodeSets, ...(settings !== undefined ? { settings } : {}) });
      return {
        schemas,
        byType: new Map(schemas.map((schema) => [schema.type, schema])),
        expiresAt: this.now() + ttlMs,
      };
    })();
    this.inflight = promise;
    try {
      const entry = await promise;
      // A refresh started before invalidate() must not repopulate the cache.
      if (this.generation === generation) this.entry = entry;
      return entry;
    } finally {
      if (this.inflight === promise) this.inflight = undefined;
    }
  }
}

/** Anything that resolves a palette schema by Node-RED node type (PaletteCache, PatchSchemaSource). */
export interface SchemaSourceLike {
  get(type: string): Promise<NodeSchemaLike | undefined>;
}

/** Palette schemas keyed by type for every node type present in `flows`. */
export async function schemaMapForFlows(
  flows: readonly NodeRedNode[],
  source: SchemaSourceLike,
): Promise<Map<string, NodeSchemaLike>> {
  const map = new Map<string, NodeSchemaLike>();
  for (const type of new Set(flows.map((node) => node.type))) {
    const schema = await source.get(type);
    if (schema) map.set(type, schema);
  }
  return map;
}
