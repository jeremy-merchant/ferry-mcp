import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    maxWorkers: 8,
    // Some tests start a real browser or many processes, which takes a while on a slow computer.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
