// SIGN-IN RATE LIMITS (2026-11-18; Paul Martel's review, items 3 and 11 — B-6, B-14, B-15).
//
// A sign-in code was five guesses, and a new code was free and immediate: guessing a 6-digit code took enough
// requests, never enough time. A hit is the whole account, an admin's included. And nothing capped the mail a
// single address, a single caller or the whole Home could make sign-in@ send — with email the only way in, a
// suspended sender is an outage (the shared Cloudflare quota already broke production mail once, 2026-10-22).
//
// Counted atomically (Upstash INCR + EXPIRE NX, the same store as the per-code counter in otp-attempts.ts), in
// fixed windows that start at the first event. Each limit refuses with 429 and a plain message; nothing is
// compared or sent once a limit is passed. Every number can be set per deployment (SIGNIN_LIMIT_*), never
// switched off. A store with no atomic increment (the in-memory test KV) counts nothing.
import type { KVNamespace } from './server-broker';

export interface SigninLimit { max: number; windowSeconds: number }

const HOUR = 3600;
const DAY = 86_400;

/** The defaults: generous for a person who mistypes or never receives the email, far too few to guess a code
 *  (20 failed tries a day against 1,000,000 codes). */
export const SIGNIN_LIMITS = {
  /** Codes SENT to one address. */
  sendPerAddressHour: { max: 5, windowSeconds: HOUR },
  sendPerAddressDay: { max: 10, windowSeconds: DAY },
  /** Code requests from one IP (any address). */
  sendPerIpHour: { max: 30, windowSeconds: HOUR },
  /** Every code email this Home sends, all addresses. */
  sendTotalDay: { max: 2000, windowSeconds: DAY },
  /** WRONG codes for one address, across every code it was sent. */
  failPerAddressHour: { max: 10, windowSeconds: HOUR },
  failPerAddressDay: { max: 20, windowSeconds: DAY },
  /** Verify attempts from one IP (any address, right or wrong). */
  verifyPerIpHour: { max: 60, windowSeconds: HOUR },
  /** ALL mail this Home sends (codes, invites, verifications), counted in sendEmail itself (items 11, B-14/B-15). */
  mailPerRecipientDay: { max: 15, windowSeconds: DAY },
  mailPerSenderHour: { max: 20, windowSeconds: HOUR },
  mailTotalDay: { max: 3000, windowSeconds: DAY },
} as const satisfies Record<string, SigninLimit>;

export type SigninLimitName = keyof typeof SIGNIN_LIMITS;

/** SIGNIN_LIMIT_SEND_TOTAL_DAY=5000 overrides sendTotalDay's max, and so on. Only a positive integer is taken. */
export function limitFor(name: SigninLimitName, env: Record<string, unknown>): SigninLimit {
  const base = SIGNIN_LIMITS[name];
  const envName = `SIGNIN_LIMIT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
  const raw = env[envName];
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? { ...base, max: n } : base;
}

/** The caller's IP as Vercel reports it (`x-real-ip`, set by the platform), else the first `x-forwarded-for` hop.
 *  Empty when neither is present: per-IP limits then do not apply, the per-address and total ones still do. */
export function callerIp(request: Request): string {
  const real = request.headers.get('x-real-ip')?.trim();
  if (real) return real;
  return (request.headers.get('x-forwarded-for') ?? '').split(',')[0]!.trim();
}

/** Counts one event against `name` for `subject` and says whether it is still within the limit. */
export async function countSignin(
  kv: KVNamespace, env: Record<string, unknown>, name: SigninLimitName, subject: string,
): Promise<{ allowed: boolean; count: number; max: number }> {
  const limit = limitFor(name, env);
  if (!kv.incr || !subject) return { allowed: true, count: 0, max: limit.max };
  const count = await kv.incr(`signin-limit:${name}:${subject}`, limit.windowSeconds);
  return { allowed: count <= limit.max, count, max: limit.max };
}

/** Reads a counter without counting (e.g. "has this address already failed too often?"). */
export async function signinCount(kv: KVNamespace, name: SigninLimitName, subject: string): Promise<number> {
  if (!subject) return 0;
  const raw = await kv.get(`signin-limit:${name}:${subject}`).catch(() => null);
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Check every limit FIRST, then count all of them — only when none is passed (Paul Martel, 2026-11-20). Counting first
 * meant a refused request still used up the other counters: a caller already over its IP limit kept spending the
 * victim address's allowance. Returns the first limit that refuses, or null when the event was counted. The read and
 * the increment are not one atomic step; two racing requests can each pass a check at max-1 — the overshoot is the
 * number of concurrent requests, never unbounded.
 */
export async function checkThenCount(
  kv: KVNamespace, env: Record<string, unknown>, checks: ReadonlyArray<readonly [SigninLimitName, string]>,
): Promise<{ name: SigninLimitName; count: number; max: number } | null> {
  if (!kv.incr) return null;
  for (const [name, subject] of checks) {
    if (!subject) continue;
    const max = limitFor(name, env).max;
    const count = await signinCount(kv, name, subject);
    if (count >= max) return { name, count, max };
  }
  for (const [name, subject] of checks) if (subject) await countSignin(kv, env, name, subject);
  return null;
}

export const TOO_MANY = 'Too many sign-in attempts. Wait an hour and try again, or contact support.';
