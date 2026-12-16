import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Tags each run and removes the per-worker git-fixture roots (empty gitconfig, keypairs).
    globalSetup: ["tests/helpers/git-fixture.ts"],
    testTimeout: 60000,
    hookTimeout: 60000,
    // Cap Win32 fork pressure: each worker spawns many short-lived git/ssh-keygen processes,
    // and NTFS + Defender contention turns unbounded parallelism into pipe stalls/timeouts.
    maxWorkers: process.platform === "win32" ? 2 : undefined,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
    },
  },
});
