import { defineConfig } from "vitest/config";

export default defineConfig({
  // The vector test imports testdata/vectors/crypto.json from the repository root.
  server: { fs: { allow: [".."] } },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text"],
      // Every source file counts, even without tests (P1-07).
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "src/testutil/**"],
      // Coverage gate (docs/TESTING.md): never lowered.
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
  },
});
