import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["adapters/**/*.test.ts", "src/**/*.test.ts"],
    // Starting a database container can take a while, especially on first pull.
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
