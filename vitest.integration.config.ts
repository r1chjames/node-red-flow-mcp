import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test-integration/**/*.test.ts"],
    // Container-mutating tests share one Node-RED instance; serialize files to avoid rev races.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
