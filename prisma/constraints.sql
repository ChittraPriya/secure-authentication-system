-- Constraints Prisma's schema language can't express. Applied after every `prisma db push`
-- by `npm run db:push`. Valid on both SQLite and PostgreSQL.

-- At most ONE active (unrevoked) session per user. createSession() serialises concurrent
-- sign-ins with a row lock; this index is the backstop the database enforces regardless.
CREATE UNIQUE INDEX IF NOT EXISTS "Session_one_active_per_user"
  ON "Session" ("userId")
  WHERE "revokedAt" IS NULL;
