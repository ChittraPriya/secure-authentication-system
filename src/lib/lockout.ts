import { logEvent } from "./audit";
import { db } from "./db";
import { OtpError, verifyOtp, type OtpPurpose } from "./otp";

/**
 * ACCOUNT LOCKOUT: 5 wrong codes lock the account for one hour.
 *
 * The counter lives on the User row, not on the code or the identifier, so it survives:
 *  - a reissued code (issueOtp never touches it), and
 *  - switching between the user's linked email and phone (both resolve to the same user).
 * It resets only on a successful verification, or once an expired lock is cleared.
 * Passkey sign-in is not blocked: it can't be brute-forced and is the user's way back in.
 */
export const LOCK_AFTER_FAILURES = 5;
export const LOCK_DURATION_MS = 60 * 60 * 1000;

function lockedError(until: Date) {
  const retryAfter = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000));
  const minutes = Math.ceil(retryAfter / 60);
  return new OtpError(
    `Too many incorrect codes. For your security, code sign-in is locked for ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    429,
    retryAfter,
    "LOCKED",
  );
}

/** Returns the lock expiry if the account is locked now; clears an expired lock. */
export async function activeLock(userId: string): Promise<Date | null> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { otpLockedUntil: true } });
  const until = user?.otpLockedUntil;
  if (!until) return null;
  if (until.getTime() > Date.now()) return until;
  // Lock has expired: start a fresh count. Conditional so a lock set in the meantime survives.
  await db.user.updateMany({ where: { id: userId, otpLockedUntil: until }, data: { failedOtpAttempts: 0, otpLockedUntil: null } });
  return null;
}

export async function assertNotLocked(userId: string) {
  const until = await activeLock(userId);
  if (until) throw lockedError(until);
}

/** Counts one wrong code. The increment is atomic, so parallel failures are all counted. */
export async function recordFailure(userId: string): Promise<Date | null> {
  const { failedOtpAttempts } = await db.user.update({
    where: { id: userId },
    data: { failedOtpAttempts: { increment: 1 } },
    select: { failedOtpAttempts: true },
  });
  if (failedOtpAttempts < LOCK_AFTER_FAILURES) return null;

  const until = new Date(Date.now() + LOCK_DURATION_MS);
  const set = await db.user.updateMany({ where: { id: userId, otpLockedUntil: null }, data: { otpLockedUntil: until } });
  if (set.count === 1) await logEvent(userId, "ACCOUNT_LOCKED", undefined, `After ${LOCK_AFTER_FAILURES} incorrect codes`);
  return (await activeLock(userId)) ?? until;
}

export async function recordSuccess(userId: string) {
  await db.user.update({ where: { id: userId }, data: { failedOtpAttempts: 0, otpLockedUntil: null } });
}

/**
 * Verifies a code for a known account, enforcing the account lockout around verifyOtp().
 * Every code-verification route for an existing user goes through here.
 */
export async function verifyOtpForUser(userId: string, identifier: string, purpose: OtpPurpose, code: string) {
  await assertNotLocked(userId);
  try {
    await verifyOtp(identifier, purpose, code);
  } catch (e) {
    if (e instanceof OtpError && e.kind === "INCORRECT") {
      const until = await recordFailure(userId);
      if (until) throw lockedError(until);
    }
    throw e;
  }
  // A correct code that raced with wrong guesses which locked the account is still refused.
  await assertNotLocked(userId);
  await recordSuccess(userId);
}
