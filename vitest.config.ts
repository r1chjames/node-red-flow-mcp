import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Never write to the developer's own data directory.
    env: { DATA_DIR: join(tmpdir(), "node-red-flow-mcp-test") },
    include: ["test/**/*.test.ts"],
  },
});
