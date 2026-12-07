import { configDefaults, defineConfig } from "vitest/config";

// Unit tests only. Integration tests need a database: run them with `npm run test:int` (SQLite)
// or `npm run test:pg` (PostgreSQL in Docker).
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "src/**/*.int.test.ts"],
  },
});
