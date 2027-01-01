import { homedir } from "node:os";
import { join } from "node:path";

/** Root for everything the server writes. Each path can still be set on its own. */
export function dataDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.DATA_DIR?.trim() || join(homedir(), ".node-red-flow-mcp");
}
