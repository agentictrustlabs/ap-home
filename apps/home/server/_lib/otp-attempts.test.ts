// Security audit H-05: parallel guesses must not all be compared. With an atomic counter, only the first
// MAX_OTP_ATTEMPTS tries are admitted however many arrive at once.
import { describe, expect, it } from 'vitest';
import { admitOtpTry, clearOtpTries, MAX_OTP_ATTEMPTS } from './otp-attempts';

function atomicKv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => ({ keys: [], list_complete: true }),
    // Single-threaded JS makes this increment atomic, like Redis INCR.
    incr: async (k: string) => { const n = Number(m.get(k) ?? 0) + 1; m.set(k, String(n)); return n; },
  };
}

describe('admitOtpTry', () => {
  it('admits only the first MAX tries of a parallel burst', async () => {
    const kv = atomicKv();
    const results = await Promise.all(Array.from({ length: 20 }, () => admitOtpTry(kv, 'emailotp:abc')));
    expect(results.filter((r) => r?.allowed)).toHaveLength(MAX_OTP_ATTEMPTS);
  });

  it('a new code starts a fresh count', async () => {
    const kv = atomicKv();
    for (let i = 0; i < MAX_OTP_ATTEMPTS + 1; i++) await admitOtpTry(kv, 'emailotp:abc');
    expect((await admitOtpTry(kv, 'emailotp:abc'))?.allowed).toBe(false);
    await clearOtpTries(kv, 'emailotp:abc');
    expect((await admitOtpTry(kv, 'emailotp:abc'))?.allowed).toBe(true);
  });

  it('returns null on a store without atomic increment (the caller keeps its own count)', async () => {
    const { incr: _incr, ...plain } = atomicKv();
    expect(await admitOtpTry(plain, 'emailotp:abc')).toBeNull();
  });
});
