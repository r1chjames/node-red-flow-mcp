import { z } from "zod";
import { McpError } from "../errors.js";
import type { NodeRedClient } from "../nodered/client.js";
import { PaletteCache } from "../palette/cache.js";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { clientFromEnv } from "../nodered/connection.js";
import { invoke, readTool } from "./shared.js";

export interface PaletteToolsOptions {
  /** Override the Admin API client (tests); defaults to NODERED_URL / NODERED_TOKEN. */
  client?: NodeRedClient;
  /** Override the palette cache (tests). */
  cache?: PaletteCache;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Builds a palette cache with a lazily created Admin API client, so registration
 * never requires NODERED_TOKEN.
 */
export function createPaletteCache(options: PaletteToolsOptions = {}): PaletteCache {
  let client = options.client;
  const getClient = (): NodeRedClient => {
    client ??= clientFromEnv();
    return client;
  };
  return new PaletteCache({
    source: {
      getNodes: () => getClient().getNodes(),
      getNodesHtml: () => getClient().getNodesHtml(),
      getSettings: () => getClient().getSettings(),
    },
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

let sharedCache: PaletteCache | undefined;

/**
 * The process-wide palette cache. The HTTP transport registers the tools again for every
 * request, so a cache created during registration would never be hit.
 */
export function getSharedPaletteCache(): PaletteCache {
  sharedCache ??= createPaletteCache();
  return sharedCache;
}

/** Forgets the shared cache and its Admin API client (tests). */
export function resetSharedPaletteCache(): void {
  sharedCache = undefined;
}

export function registerPaletteTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: PaletteToolsOptions = {},
): void {
  let cache = options.cache;
  const getCache = (): PaletteCache => {
    cache ??= createPaletteCache(options);
    return cache;
  };

  readTool(
    registrar,
    "list_node_types",
    "List installed Node-RED node types with module, category and input/output summary, optionally filtered by module or category.",
    {
      module: z.string().optional(),
      category: z.string().optional(),
    },
    (args) =>
      invoke(async () => {
        const schemas = await getCache().list();
        const moduleNames = [
          ...new Set(
            schemas.map((schema) => schema.module).filter((name): name is string => name !== undefined),
          ),
        ].sort();
        const nodeTypes = schemas
          .filter((schema) => args.module === undefined || schema.module === args.module)
          .filter((schema) => args.category === undefined || schema.category === args.category)
          .map((schema) => ({
            type: schema.type,
            ...(schema.module !== undefined ? { module: schema.module } : {}),
            ...(schema.category !== undefined ? { category: schema.category } : {}),
            inputs: schema.inputs,
            outputs: schema.outputs,
          }));
        return { count: nodeTypes.length, modules: moduleNames, node_types: nodeTypes };
      }),
  );

  readTool(
    registrar,
    "get_node_schema",
    "Get the extracted schema for one node type: defaults (value, type, required), credential key names, inputs/outputs and help summary.",
    { type: z.string().min(1) },
    (args) =>
      invoke(async () => {
        const schema = await getCache().get(args.type);
        if (!schema) {
          throw new McpError(
            "ERR_UNKNOWN_NODE_TYPE",
            `Unknown node type "${args.type}": not present in the live palette`,
            { type: args.type },
          );
        }
        return schema;
      }),
  );
}
