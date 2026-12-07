import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db";
import { activeLock, LOCK_AFTER_FAILURES, LOCK_DURATION_MS, verifyOtpForUser } from "../../lockout";
import { issueOtp, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, OtpError, verifyOtp } from "../../otp";
import { rotateSession, type NewSession } from "../../session-store";

// Integration tests: real database, real transactions. Run with `npm run test:int` (SQLite)
// or `npm run test:pg` (PostgreSQL). All data is synthetic.

const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

async function makeUser() {
  const tag = randomBytes(4).toString("hex");
  return db.user.create({
    data: {
      firstName: "Test",
      surname: "User",
      dob: new Date("1995-01-01"),
      email: `user-${tag}@example.test`,
      phone: `+9199${String(parseInt(tag, 16)).padStart(8, "0").slice(-8)}`,
      verifiedAt: new Date(),
    },
  });
}

function device(i: number): NewSession {
  return {
    deviceId: randomBytes(16).toString("hex"),
    deviceLabel: `Test device ${i}`,
    method: "OTP",
    ip: null,
    userAgent: null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  };
}

/** Rejection reason of a promise, or null if it resolved. */
async function errorOf(p: Promise<unknown>) {
  try {
    await p;
    return null;
  } catch (e) {
    return e as OtpError;
  }
}

beforeEach(async () => {
  await db.user.deleteMany(); // cascades to sessions, passkeys, events
  await db.otpCode.deleteMany();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("one active session under concurrent sign-ins", () => {
  it("leaves exactly one active session when sign-ins race", async () => {
    const user = await makeUser();
    await rotateSession(user.id, device(0)); // an existing session on another device

    for (let round = 0; round < 20; round++) {
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => rotateSession(user.id, device(i + 1))));

      const active = await db.session.findMany({ where: { userId: user.id, revokedAt: null } });
      expect(active).toHaveLength(1);
      // Every session that lost the race is revoked, so getSession() reports it as revoked
      // and the old device's cookie stops working.
      const losers = results.map((r) => r.session.id).filter((id) => id !== active[0].id);
      const revoked = await db.session.count({ where: { id: { in: losers }, revokedAt: { not: null } } });
      expect(revoked).toBe(losers.length);
    }
  });

  it("the database itself rejects a second active session (partial unique index)", async () => {
    const user = await makeUser();
    await db.session.create({ data: { userId: user.id, ...device(1) } });
    await expect(db.session.create({ data: { userId: user.id, ...device(2) } })).rejects.toMatchObject({ code: "P2002" });

    // A revoked session is outside the index, so history is kept.
    await db.session.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
    await expect(db.session.create({ data: { userId: user.id, ...device(3) } })).resolves.toBeTruthy();
  });
});

describe("per-code attempt limit", () => {
  it("allows at most 5 guesses on one code, even in parallel", async () => {
    const user = await makeUser();
    const { code } = await issueOtp(user.email!, "LOGIN");

    await Promise.allSettled(Array.from({ length: 20 }, () => verifyOtp(user.email!, "LOGIN", wrong(code))));

    const row = await db.otpCode.findFirstOrThrow({ where: { identifier: user.email! } });
    expect(row.attempts).toBe(OTP_MAX_ATTEMPTS);
    expect(row.consumedAt).not.toBeNull();
    // The burned code no longer works, even when correct.
    expect(await errorOf(verifyOtp(user.email!, "LOGIN", code))).toBeInstanceOf(OtpError);
  });
});

describe("account lockout", () => {
  it("survives a reissued code and switching between linked email and phone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = await makeUser();
    const email = user.email!;
    const phone = user.phone!;

    // 3 wrong codes by email.
    const first = await issueOtp(email, "LOGIN");
    for (let i = 0; i < 3; i++) {
      expect((await errorOf(verifyOtpForUser(user.id, email, "LOGIN", wrong(first.code))))?.kind).toBe("INCORRECT");
    }

    // A reissued email code does not reset the count: 1 more wrong.
    vi.setSystemTime(Date.now() + OTP_RESEND_COOLDOWN_MS + 1000);
    const second = await issueOtp(email, "LOGIN");
    expect((await errorOf(verifyOtpForUser(user.id, email, "LOGIN", wrong(second.code))))?.kind).toBe("INCORRECT");

    // Switching to the phone does not reset it either: the 5th wrong code locks the account.
    const third = await issueOtp(phone, "LOGIN");
    const fifth = await errorOf(verifyOtpForUser(user.id, phone, "LOGIN", wrong(third.code)));
    expect(fifth?.kind).toBe("LOCKED");
    expect(await activeLock(user.id)).not.toBeNull();

    // While locked, even a correct code on either contact is refused.
    expect((await errorOf(verifyOtpForUser(user.id, phone, "LOGIN", third.code)))?.kind).toBe("LOCKED");
    expect((await errorOf(verifyOtpForUser(user.id, email, "LOGIN", second.code)))?.kind).toBe("LOCKED");
    expect(await db.securityEvent.count({ where: { userId: user.id, type: "ACCOUNT_LOCKED" } })).toBe(1);

    // One hour later the lock has expired and a fresh code works.
    vi.setSystemTime(Date.now() + LOCK_DURATION_MS + 1000);
    expect(await activeLock(user.id)).toBeNull();
    const fresh = await issueOtp(email, "LOGIN");
    await expect(verifyOtpForUser(user.id, email, "LOGIN", fresh.code)).resolves.toBeUndefined();
    expect(await db.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ failedOtpAttempts: 0, otpLockedUntil: null });
  });

  it("locks after 5 wrong codes even when they arrive in parallel", async () => {
    const user = await makeUser();
    const { code } = await issueOtp(user.email!, "LOGIN");

    await Promise.allSettled(Array.from({ length: 12 }, () => verifyOtpForUser(user.id, user.email!, "LOGIN", wrong(code))));

    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.failedOtpAttempts).toBeGreaterThanOrEqual(LOCK_AFTER_FAILURES);
    expect(after.otpLockedUntil).not.toBeNull();
  });

  it("a correct code before the limit resets the count", async () => {
    const user = await makeUser();
    const { code } = await issueOtp(user.email!, "LOGIN");
    for (let i = 0; i < LOCK_AFTER_FAILURES - 1; i++) await errorOf(verifyOtpForUser(user.id, user.email!, "LOGIN", wrong(code)));

    await verifyOtpForUser(user.id, user.email!, "LOGIN", code);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).failedOtpAttempts).toBe(0);
  });
});
