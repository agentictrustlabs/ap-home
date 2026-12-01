// A new phone code does not buy fresh guesses (the same rule as email-verify; signin-limits.ts): wrong codes are counted
// per number across every code it was sent, and each code's own tries are counted atomically before comparing (H-05).
import { beforeEach, describe, expect, it } from 'vitest';
import { onRequestPost as verify } from './phone-verify';
import { phoneHash } from '../../src/lib/kv-indexer';

function kv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    incr: async (k: string) => { const n = Number(m.get(k) ?? 0) + 1; m.set(k, String(n)); return n; },
    m,
  };
}

const PHONE = '+15551230000';
const req = (otp: string, ip: string) =>
  new Request('https://home.test/connect/phone/verify', { method: 'POST', body: JSON.stringify({ phone: PHONE, otp }), headers: { 'x-real-ip': ip } });

describe('phone sign-in limits', () => {
  let env: { AUTH_CODES: ReturnType<typeof kv>; DEMO_SSO_AUD: string };
  beforeEach(() => { env = { AUTH_CODES: kv(), DEMO_SSO_AUD: 'demo-sso' }; });
  /** What phone-start stores for a self-delivered code: a new code record with attempts reset to 0. */
  const newCode = async (code: string) => {
    const key = `phoneverify:${await phoneHash(PHONE)}`;
    env.AUTH_CODES.m.set(key, JSON.stringify({ aud: 'demo-sso', provider: 'dev', code, attempts: 0 }));
    env.AUTH_CODES.m.delete(`otp-tries:${key}`);
  };

  it('10 wrong codes across fresh codes lock the number; even the right code is then refused', async () => {
    let n = 0;
    for (let c = 0; c < 2; c++) {
      await newCode('111111');
      for (let g = 0; g < 5; g++) await verify({ request: req('000000', `198.51.100.${n++}`), env } as never);
    }
    await newCode('222222');
    const r = await verify({ request: req('222222', '198.51.100.99'), env } as never);
    expect(r.status).toBe(429);
    expect(((await r.json()) as { reason?: string }).reason).toBe('rate_limited');
  });

  it('a parallel burst against one code compares at most five guesses', async () => {
    await newCode('333333');
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => verify({ request: req('000000', `203.0.113.${i}`), env } as never)));
    const errors = await Promise.all(rs.map(async (r) => ((await r.json()) as { error?: string }).error));
    expect(errors.filter((e) => e === 'incorrect code').length).toBeLessThanOrEqual(5);
  });
});
