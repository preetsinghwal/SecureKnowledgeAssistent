import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // system and integration tests share one database and one rate limiter
    fileParallelism: false,
  },
});
