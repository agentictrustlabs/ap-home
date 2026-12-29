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

// Scope these two overrides to the login email route. SMS, account badges,
// aggregate budgets and failed guesses continue to use their own limits.
export function emailSendLimits(env: Record<string, unknown>): Record<string, unknown> {
  const limits: Record<string, unknown> = {
    SIGNIN_LIMIT_SEND_PER_IP_HOUR: env.SIGNIN_LIMIT_SEND_PER_IP_HOUR,
    SIGNIN_LIMIT_SEND_TOTAL_DAY: env.SIGNIN_LIMIT_SEND_TOTAL_DAY,
  };
  for (const window of ['HOUR', 'DAY']) {
    const value = env['SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_' + window];
    const key = 'SIGNIN_LIMIT_SEND_PER_ADDRESS_' + window;
    limits[key] = typeof value === 'string' && /^\d+$/.test(value.trim()) &&
      Number.isSafeInteger(Number(value)) && Number(value) > 0 ? value : env[key];
  }
  return limits;
}

type Checks = ReadonlyArray<readonly [SigninLimitName, string]>;
type Refusal = { name: SigninLimitName; count: number; max: number; retryAfter?: number };

async function refusal(kv: KVNamespace, name: SigninLimitName, subject: string, count: number, max: number): Promise<Refusal> {
  const seconds = await kv.ttl?.(`signin-limit:${name}:${subject}`).catch(() => null);
  return { name, count, max, ...(seconds && Number.isSafeInteger(seconds) && seconds > 0 ? { retryAfter: seconds } : {}) };
}

// When both the hour and day block a request, report the later reset.
// The count and expiry are read separately. An unknown expiry cannot
// justify promising a time when the address will be usable again.
export async function signinBlock(kv: KVNamespace, env: Record<string, unknown>, checks: Checks): Promise<Refusal | null> {
  // Only the independent counter reads overlap. Keep the caller's priority
  // for equal reset times and finish every check before the first increment.
  const results = await Promise.all(checks.map(async ([name, subject]) => {
    if (!subject) return null;
    const max = limitFor(name, env).max;
    const count = await signinCount(kv, name, subject);
    return count >= max ? refusal(kv, name, subject, count, max) : null;
  }));
  let block: Refusal | null = null;
  for (const next of results) {
    if (next && (!block || (next.retryAfter ?? Infinity) > (block.retryAfter ?? Infinity))) block = next;
  }
  return block;
}

/** Check every limit before counting so a blocked caller can't spend a recipient's allowance.
 * Also check each atomic increment in case a concurrent request took the last slot. */
export async function checkThenCount(
  kv: KVNamespace, env: Record<string, unknown>, checks: Checks,
): Promise<Refusal | null> {
  if (!kv.incr) return null;
  const block = await signinBlock(kv, env, checks);
  if (block) return block;
  for (const [name, subject] of checks) {
    if (!subject) continue;
    const result = await countSignin(kv, env, name, subject);
    if (!result.allowed) return refusal(kv, name, subject, result.count, result.max);
  }
  return null;
}

export function emailLimitResponse(block: Refusal, cors: Record<string, string>): Response {
  const window = SIGNIN_LIMITS[block.name].windowSeconds === DAY ? '24-hour' : 'hourly';
  const activity = block.name.startsWith('send') ? 'sending sign-in codes' : 'checking sign-in codes';
  const seconds = block.retryAfter;
  const minutes = Math.ceil((seconds ?? 0) / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const wait = [hours && hours + (hours === 1 ? ' hour' : ' hours'), rest && rest + (rest === 1 ? ' minute' : ' minutes')].filter(Boolean).join(' ');
  const error = `The ${window} limit for ${activity} has been reached. ` + (wait ? `Try again in ${wait}.` : 'Try again later.');
  return Response.json({ error, reason: 'rate_limited' }, { status: 429, headers: {
    ...cors, 'cache-control': 'no-store', ...(seconds ? { 'retry-after': String(seconds) } : {}),
  } });
}

export const TOO_MANY = 'Too many sign-in attempts. Try again later, or contact support.';
