import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // These tests run memory-hard scrypt and real Chromium. More than 4 at once
    // starves them until ordinary tests hit the 5 s timeout.
    maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      exclude: ["**/*.test.ts", "dist/**", "src/test-cookie-jar.ts"],
      thresholds: {
        statements: 80,
      },
    },
  },
});
