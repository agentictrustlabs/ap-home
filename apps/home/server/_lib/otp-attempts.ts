// Security audit H-05 (2026-11-04): the one-time-code attempt count was a read-modify-write on the code record, so a
// burst of parallel guesses all read `attempts = 0` and all got compared — a 6-digit code fell to concurrency. Every
// try is now counted ATOMICALLY (Redis INCR) before the code is compared, and once the count passes the limit no
// guess is compared at all, right or wrong. The counter lives beside the code and expires with it.
import type { KVNamespace } from './server-broker';

export const MAX_OTP_ATTEMPTS = 5;

/**
 * Counts this try against `codeKey` and says whether it may be compared. Falls back to `null` (meaning "use the
 * caller's own record count") only when the store has no atomic increment — the in-memory test KV.
 */
export async function admitOtpTry(kv: KVNamespace, codeKey: string, ttlSeconds = 600): Promise<{ allowed: boolean; tries: number } | null> {
  if (!kv.incr) return null;
  const tries = await kv.incr(`otp-tries:${codeKey}`, ttlSeconds);
  return { allowed: tries <= MAX_OTP_ATTEMPTS, tries };
}

/** Forget the counter once the code is consumed or replaced. */
export async function clearOtpTries(kv: KVNamespace, codeKey: string): Promise<void> {
  await kv.delete(`otp-tries:${codeKey}`).catch(() => undefined);
}
