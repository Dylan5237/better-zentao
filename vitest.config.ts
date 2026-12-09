import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  test: {
    include:
      mode === "smoke"
        ? ["test/smoke/**/*.test.ts"]
        : ["test/{unit,contract,service,adapters,e2e}/**/*.test.ts"],
    // Windows CI SQLite migrations, NTFS lock cleanup, and child processes run slower under
    // concurrency, and GitHub-hosted Windows runners stall for tens of seconds (a test that
    // normally takes 7 s has taken 48 s). Linux keeps the tight budget and catches hangs.
    testTimeout:
      mode === "smoke" || process.platform === "win32" ? 120_000 : 15_000,
    hookTimeout: process.platform === "win32" ? 30_000 : 10_000,
    maxWorkers:
      process.platform === "win32"
        ? Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2)))
        : undefined,
    coverage: {
      include: ["src/**/*.ts", "scripts/**/*.ts"],
      thresholds: {
        lines: 80,
        "scripts/eval.ts": { lines: 80 },
        "src/{api,core/dto}/**/*.ts": { lines: 85 },
        "src/{domain,rules}/**/*.ts": { lines: 95, branches: 90 },
        "src/services/operation.ts": { lines: 95, branches: 90 },
      },
    },
  },
}));
