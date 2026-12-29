// Sign-in rate limits: a new code no longer buys five fresh guesses, and the code email is capped per address, per
// caller and for the whole Home. Ported from global-church/gcid (71b0c5fe, 299d123b; Paul Martel's review 2026-11-17).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: string[] = [];
vi.mock('../_lib/email-sender', () => ({
  emailSendingEnabled: () => true,
  otpEmail: (to: string, code: string) => ({ to, code }),
  sendEmail: async (_env: unknown, msg: { to: string; code: string }) => { sent.push(msg.code); return { ok: true }; },
}));

import { onRequestPost as start } from './email-start';
import { onRequestPost as verify } from './email-verify';
import { checkThenCount, emailSendLimits, limitFor } from '../_lib/signin-limits';

/** A KV with the atomic counter the real store (Upstash) has. */
function kv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    incr: async (k: string) => { const n = Number(m.get(k) ?? 0) + 1; m.set(k, String(n)); return n; },
    list: async () => ({ keys: [...m.keys()].map(name => ({ name })), list_complete: true }),
    ttl: async (_key: string): Promise<number | null> => null,
    m,
  };
}

const req = (path: string, body: unknown, ip = '203.0.113.7') =>
  new Request(`https://gcid.test${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': ip } });

describe('sign-in rate limits', () => {
  let env: { AUTH_CODES: ReturnType<typeof kv>; DEMO_SSO_AUD: string } & Record<string, unknown>;
  beforeEach(() => {
    sent.length = 0;
    env = { AUTH_CODES: kv(), DEMO_SSO_AUD: 'demo-sso' };
  });

  /** A fresh code each time: drop the stored code so the next start mints and sends a new one. */
  const newCode = async (email: string, ip?: string) => {
    for (const k of [...env.AUTH_CODES.m.keys()]) if (k.startsWith('emailotp:')) env.AUTH_CODES.m.delete(k);
    return start({ request: req('/connect/email/start', { email }, ip), env } as never);
  };
  const guess = (email: string, otp: string, ip?: string) => verify({ request: req('/connect/email/verify', { email, otp }, ip), env } as never);

  it('an email-only allowance admits the eleventh daily send and preserves all other guards', async () => {
    env.SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_HOUR = '10';
    env.SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_DAY = '15';
    const email = 'tester@example.org';
    for (let i = 0; i < 10; i++) expect((await newCode(email)).status).toBe(200);
    env.AUTH_CODES.ttl = async key => key.includes('Hour') ? 70 : 39841;
    const hourly = await newCode(email);
    expect(hourly.status).toBe(429);
    expect(hourly.headers.get('retry-after')).toBe('70');
    expect((await hourly.json()).error).toContain('2 minutes');
    for (const k of env.AUTH_CODES.m.keys()) if (k.includes('Hour:')) env.AUTH_CODES.m.delete(k);
    for (let i = 0; i < 5; i++) expect((await newCode(email)).status).toBe(200);
    const daily = await newCode(email);
    expect(daily.status).toBe(429);
    expect(daily.headers.get('retry-after')).toBe('39841');
    expect(daily.headers.get('cache-control')).toBe('no-store');
    expect((await daily.json()).error).toContain('11 hours 5 minutes');
    expect(sent).toHaveLength(15);
    expect(limitFor('sendPerAddressDay', env).max).toBe(10);
    expect(limitFor('failPerAddressDay', env).max).toBe(20);
    expect(limitFor('sendTotalDay', emailSendLimits(env)).max).toBe(2000);
  });

  it('reads the linked Home beside the custody lookup, and still opens the session only on a right code', async () => {
    const email = 'both@example.org';
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    env.BROKER_PRIVATE_JWK = JSON.stringify({ ...(await crypto.subtle.exportKey('jwk', pair.privateKey)), kid: 'k1', alg: 'ES256' });
    await newCode(email);
    const code = sent.at(-1)!;
    let asked!: () => void; const rotationAsked = new Promise<void>((r) => { asked = r; });
    const read = env.AUTH_CODES.get; const seen: string[] = [];
    env.AUTH_CODES.get = async (k: string) => {
      seen.push(k);
      if (/rotation/i.test(k)) asked();
      if (/^(facet|link).*email/i.test(k)) await rotationAsked; // one after the other, this never answers
      return read(k);
    };
    expect((await guess(email, code === '000000' ? '000001' : '000000')).status).toBe(400);
    expect(seen.some((k) => /rotation/i.test(k))).toBe(false); // a wrong code looks nothing up
    expect(await (await guess(email, code)).json()).toMatchObject({ status: 'bootstrap' });
    expect(seen.filter((k) => /rotation|^(facet|link).*email/i.test(k))).toHaveLength(2);
  });

  it('uses the latest active reset, with no made-up time when expiry is unavailable', async () => {
    env.SIGNIN_LIMIT_SEND_PER_ADDRESS_HOUR = '1';
    env.SIGNIN_LIMIT_SEND_PER_ADDRESS_DAY = '1';
    env.SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_DAY = '0';
    const email = 'wait@example.org';
    await newCode(email);
    env.AUTH_CODES.ttl = async key => key.includes('Hour') ? 7 : 7200;
    const denied = await newCode(email);
    expect(denied.headers.get('retry-after')).toBe('7200');
    expect((await denied.json()).error).toContain('24-hour limit');
    env.AUTH_CODES.ttl = async () => { throw Error('no expiry'); };
    const unknown = await newCode(email);
    expect(unknown.status).toBe(429);
    expect(unknown.headers.has('retry-after')).toBe(false);
    expect((await unknown.json()).error).toContain('Try again later');
    expect(sent).toHaveLength(1);
  });

  it('starts all budget reads together and waits for the last refusal before counting', async () => {
    const store = kv();
    let finish!: (value: string) => void;
    const late = new Promise<string>(resolve => { finish = resolve; });
    const get = vi.spyOn(store, 'get').mockImplementation(async key => key.includes('Day') ? late : null);
    const count = vi.spyOn(store, 'incr');
    const pending = checkThenCount(store, {}, [['sendPerAddressDay', 'a'], ['sendPerAddressHour', 'a'], ['sendPerIpHour', 'b']]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(count).not.toHaveBeenCalled();
    finish('100');
    expect(await pending).toMatchObject({ name: 'sendPerAddressDay' });
    expect(count).not.toHaveBeenCalled();
  });

  it('admits only one concurrent request for the last slot', async () => {
    const store = kv();
    const reserve = () => checkThenCount(store, { SIGNIN_LIMIT_SEND_PER_ADDRESS_DAY: '1' }, [['sendPerAddressDay', 'hash']]);
    const results = await Promise.all([reserve(), reserve()]);
    expect(results.filter(x => x === null)).toHaveLength(1);
  });

  it('stops sending codes to one address after 5 in an hour', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await newCode('victim@example.org', `198.51.100.${i}`)).status);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes[5]).toBe(429);
    expect(sent).toHaveLength(5);
  });

  it('stops one caller after 30 code requests in an hour, whatever the addresses', async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await newCode(`a${i}@example.org`)).status;
    expect(last).toBe(429);
    expect(sent).toHaveLength(30);
  });

  it('caps the code email for the whole Home (configurable, never off)', async () => {
    env.SIGNIN_LIMIT_SEND_TOTAL_DAY = '3';
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await newCode(`b${i}@example.org`, `192.0.2.${i}`)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    env.SIGNIN_LIMIT_SEND_TOTAL_DAY = '0'; // not a positive integer: ignored, the default stands
    expect(limitFor('sendTotalDay', env).max).toBe(2000);
  });

  it('a new code does not buy fresh guesses: 10 wrong codes in an hour lock the address, even a right code is refused', async () => {
    const email = 'admin@example.org';
    let wrong = 0;
    // Two codes' worth of wrong guesses (5 each), from different callers so the per-IP limit is not what stops it.
    for (let c = 0; c < 2; c++) {
      await newCode(email, `198.51.100.${c}`);
      for (let g = 0; g < 5; g++) { await guess(email, '000000', `198.51.100.${10 + wrong}`); wrong++; }
    }
    expect(wrong).toBe(10);
    await newCode(email, '198.51.100.99');
    const right = sent.at(-1)!;
    const r = await guess(email, right, '198.51.100.98');
    expect(r.status).toBe(429);
    expect(((await r.json()) as { reason?: string }).reason).toBe('rate_limited');
  });

  it('a right code inside the allowance still signs in past the limit checks', async () => {
    const email = 'person@example.org';
    await newCode(email);
    await guess(email, '000000');
    // Past the limits the route goes on to issue a session, which needs the broker key this test does not set up:
    // reaching that step (a throw about BROKER_PRIVATE_JWK, or any answer but 429) is the proof the limits let it by.
    const outcome = await guess(email, sent.at(-1)!).then((r) => `status ${r.status}`, (e: Error) => `threw ${e.message}`);
    expect(outcome).not.toBe('status 429');
    expect(outcome).not.toMatch(/status 400/);
  });

  it('stops one caller after 60 verify attempts in an hour', async () => {
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await guess(`c${i}@example.org`, '123456')).status;
    expect(last).toBe(429);
  });
});

describe('caps on every email the Home sends', () => {
  it('refuses the 16th mail to one recipient in a day, and counts senders and the total', async () => {
    const { sendEmail } = await vi.importActual<typeof import('../_lib/email-sender')>('../_lib/email-sender');
    const store = kv();
    const env = { AUTH_CODES: store }; // no mail rail configured: an allowed send is logged and returns ok
    const msg = { to: 'someone@example.org', subject: 's', html: 'h' };
    const results: boolean[] = [];
    for (let i = 0; i < 16; i++) results.push((await sendEmail(env as never, msg)).ok);
    expect(results.slice(0, 15).every(Boolean)).toBe(true);
    expect(results[15]).toBe(false);
    const sender = { session: 't', as: '0x' + 'ab'.repeat(20) };
    const bySender: boolean[] = [];
    for (let i = 0; i < 21; i++) bySender.push((await sendEmail(env as never, { ...msg, to: `r${i}@example.org` }, sender)).ok);
    expect(bySender.filter(Boolean)).toHaveLength(20);
  });
});

describe('follow-ups (Paul Martel, 2026-11-20)', () => {
  let env: { AUTH_CODES: ReturnType<typeof kv>; DEMO_SSO_AUD: string } & Record<string, unknown>;
  beforeEach(() => {
    sent.length = 0;
    env = { AUTH_CODES: kv(), DEMO_SSO_AUD: 'demo-sso' };
  });
  const newCode = async (email: string, ip?: string) => {
    for (const k of [...env.AUTH_CODES.m.keys()]) if (k.startsWith('emailotp:')) env.AUTH_CODES.m.delete(k);
    return start({ request: req('/connect/email/start', { email }, ip), env } as never);
  };

  it('checks before counting: a caller over its own limit does not spend the address allowance', async () => {
    env.SIGNIN_LIMIT_SEND_PER_IP_HOUR = '2';
    const attacker: number[] = [];
    for (let i = 0; i < 6; i++) attacker.push((await newCode('victim@example.org', '203.0.113.66')).status);
    expect(attacker).toEqual([200, 200, 429, 429, 429, 429]);
    // The victim still has 5 - 2 = 3 codes this hour from elsewhere; counting first would have left none.
    const victim: number[] = [];
    for (let i = 0; i < 4; i++) victim.push((await newCode('victim@example.org', `198.51.100.${i}`)).status);
    expect(victim).toEqual([200, 200, 200, 429]);
  });

  it('a sign-in code is not counted against the shared mail totals', async () => {
    const { sendEmail } = await vi.importActual<typeof import('../_lib/email-sender')>('../_lib/email-sender');
    const store = kv();
    const msg = { to: 'someone@example.org', subject: 's', html: 'h' };
    for (let i = 0; i < 20; i++) expect((await sendEmail({ AUTH_CODES: store } as never, { ...msg, signinCode: true })).ok).toBe(true);
    expect([...store.m.keys()].some((k) => k.startsWith('signin-limit:mail'))).toBe(false);
    // Other mail is still capped.
    const other: boolean[] = [];
    for (let i = 0; i < 16; i++) other.push((await sendEmail({ AUTH_CODES: store } as never, msg)).ok);
    expect(other.filter(Boolean)).toHaveLength(15);
  });

  it('makeEnv passes every SIGNIN_LIMIT_* through', async () => {
    process.env.SIGNIN_LIMIT_SEND_TOTAL_DAY = ' 5000 ';
    const { makeEnv } = await import('../../app/_lib/env');
    const e = makeEnv() as unknown as Record<string, unknown>;
    expect(e.SIGNIN_LIMIT_SEND_TOTAL_DAY).toBe('5000');
    expect(limitFor('sendTotalDay', e).max).toBe(5000);
    delete process.env.SIGNIN_LIMIT_SEND_TOTAL_DAY;
  });
});
