import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  test: {
    include:
      mode === "smoke"
        ? ["test/smoke/**/*.test.ts"]
        : ["test/{unit,contract,service,adapters,e2e}/**/*.test.ts"],
    testTimeout: mode === "smoke" ? 120_000 : 15_000,
    // SQLite migrations and eval child processes contend for CPU and disk on Windows CI.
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
