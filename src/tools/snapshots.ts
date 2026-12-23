import { z } from "zod";
import type { ServerContext, ToolRegistrar } from "../server.js";
import { SnapshotStore } from "../snapshots/store.js";
import { invoke, readTool } from "./inspect.js";

export interface SnapshotToolsOptions {
  /** Override the store (tests); defaults to a SnapshotStore from SNAPSHOT_REPO_PATH. */
  store?: SnapshotStore;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export function registerSnapshotTools(
  registrar: ToolRegistrar,
  _context: ServerContext,
  options: SnapshotToolsOptions = {},
): void {
  readTool(
    registrar,
    "list_snapshots",
    `List pre-deploy git snapshots newest-first: id, timestamp, caller, tier, note, Chit approval id and diff summary (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
    {
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`max snapshots to return (1-${MAX_LIMIT}; default ${DEFAULT_LIMIT})`),
    },
    (args) =>
      invoke(async () => {
        const store = options.store ?? new SnapshotStore();
        const snapshots = store.listSnapshots(args.limit ?? DEFAULT_LIMIT);
        return { count: snapshots.length, snapshots };
      }),
  );
}
