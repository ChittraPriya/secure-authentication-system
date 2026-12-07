import { db } from "./db";

export type NewSession = {
  deviceId: string;
  deviceLabel: string;
  method: "OTP" | "PASSKEY";
  ip: string | null;
  userAgent: string | null;
  expiresAt: Date;
};

/**
 * SINGLE ACTIVE DEVICE: revokes every live session for the user and creates the new one,
 * in one transaction.
 *
 * The first statement writes the user's row. On PostgreSQL that takes a row lock, so a
 * second sign-in for the same user waits here until the first commits. It then reads the
 * session the first one created and revokes it. On SQLite the write takes the database
 * write lock, which has the same effect. Without the lock, two READ COMMITTED transactions
 * could each revoke the old session and each insert a new one.
 *
 * The partial unique index in prisma/constraints.sql is the backstop: even if this lock
 * were removed, the database rejects a second active session.
 */
export async function rotateSession(userId: string, data: NewSession) {
  return db.$transaction(async (tx) => {
    const now = new Date();
    await tx.user.update({ where: { id: userId }, data: { lastLoginAt: now } });

    const active = await tx.session.findMany({ where: { userId, revokedAt: null } });
    if (active.length) {
      await tx.session.updateMany({
        where: { id: { in: active.map((s) => s.id) } },
        data: { revokedAt: now, revokedReason: "SIGNED_IN_ELSEWHERE", replacedBy: data.deviceLabel },
      });
    }
    const session = await tx.session.create({ data: { userId, ...data } });
    const displaced = active.filter((s) => s.deviceId !== data.deviceId && s.expiresAt > now);
    return { session, displaced };
  });
}
