import { defineConfig } from "vitest/config";

// Started by scripts/test-integration.mjs, which prepares the database and sets DATABASE_URL.
export default defineConfig({
  test: {
    include: ["src/**/*.int.test.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 60_000,
    env: { OTP_PEPPER: "integration-test-pepper-0123456789" },
  },
});
