// Runs the integration tests against a real database.
//   npm run test:int   → a throwaway SQLite file (prisma/test.db)
//   npm run test:pg    → PostgreSQL 16 in a throwaway Docker container
// Both apply prisma/constraints.sql, exactly as `npm run db:push` does.
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const pg = process.argv.includes("--pg");
const sh = (cmd, env = {}) => execSync(cmd, { stdio: "inherit", env: { ...process.env, ...env } });

const CONTAINER = "onekey-pg-test";
const PORT = 54329;
let schema = "prisma/schema.prisma";
let url = "file:./test.db";

try {
  if (pg) {
    url = `postgresql://postgres:test@localhost:${PORT}/onekey_test`;
    execSync(`docker rm -f ${CONTAINER}`, { stdio: "ignore" });
    sh(`docker run -d --rm --name ${CONTAINER} -e POSTGRES_PASSWORD=test -e POSTGRES_DB=onekey_test -p ${PORT}:5432 postgres:16-alpine`);
    for (let i = 0; ; i++) {
      try {
        execSync(`docker exec ${CONTAINER} pg_isready -U postgres -d onekey_test`, { stdio: "ignore" });
        break;
      } catch {
        if (i > 60) throw new Error("PostgreSQL did not start");
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    // Same schema, PostgreSQL provider. Generated into prisma/.pg (gitignored).
    mkdirSync("prisma/.pg", { recursive: true });
    schema = "prisma/.pg/schema.prisma";
    writeFileSync(schema, readFileSync("prisma/schema.prisma", "utf8").replace('provider = "sqlite"', 'provider = "postgresql"'));
    sh(`npx prisma generate --schema ${schema}`);
  }

  const env = { DATABASE_URL: url };
  sh(`npx prisma db push --force-reset --accept-data-loss --skip-generate --schema ${schema}`, env);
  sh(`npx prisma db execute --file prisma/constraints.sql --schema ${schema}`, env);
  sh(`npx vitest run -c vitest.integration.config.ts`, env);
} catch (e) {
  process.exitCode = 1;
  if (!(e && e.status)) console.error(e);
} finally {
  if (pg) {
    execSync(`docker rm -f ${CONTAINER}`, { stdio: "ignore" });
    sh("npx prisma generate"); // put the app's SQLite client back
  }
}
