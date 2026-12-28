// Spec 465 §6.3 rule 2: sign-in's code as a mailbox challenge outside this server, and the unchanged KV code for a
// Home without the binding. The challenge side here is the runtime's real module over in-memory ports, so the receipt
// this Home verifies is one the service would really sign.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent: Array<{ to: string; code: string }> = [];
vi.mock('../_lib/email-sender', () => ({
  emailSendingEnabled: () => true,
  otpEmail: (to: string, code: string) => ({ to, code }),
  sendEmail: async (_env: unknown, msg: { to: string; code: string }) => { sent.push(msg); return { ok: true }; },
}));
const kms = { answer: { ok: false, reason: 'unset' } as { ok: true; agentId: string } | { ok: false; reason: string }, calls: 0 };
vi.mock('../_lib/kms-resolve', () => ({ resolveKmsAgent: async () => { kms.calls++; return kms.answer; } }));
// The email link test below has an existing deployed recipient. The mutation
// reader itself is exercised separately with real and absent account observations.
vi.mock('../_lib/custody-change', () => ({ custodyChangeGuard: async () => null }));
vi.mock('../_lib/retired-facet', () => ({ retiredFacet: async () => false }));

import type { PrivateAgentLogin } from '@ap-home/shared/private-agent';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { onRequestPost as start } from './email-start';
import { onRequestPost as verify } from './email-verify';
import { readMailboxReceipt } from '../_lib/mailbox-challenge';
import { withRecognition } from '../_lib/recognition';
import { emailHash, readEmailFacet } from '../../src/lib/kv-indexer';
import { verifyMailboxReceipt, type MailboxChallengeService, type MailboxReceiptKey } from '@ap-home/shared/mailbox-receipt';
import {
  createMailboxChallenge, memoryMailboxChallengeStorage, webCryptoMailboxSigner,
} from '../../../agent-runtime/src/evidence/mailbox-challenge';

const HOST = 'home.example.test';
const ESTATE = 'test-estate';
const ORIGIN = `https://${HOST}`;
const AUDIENCE = 'urn:example:estate-issuer';
const AGENT = 'eip155:34348:0x' + 'ab'.repeat(20);
const OTHER_AGENT = 'eip155:34348:0x' + 'cd'.repeat(20);
const EMAIL = 'person@example.test';

function kv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    compareAndSet: async (k: string, expected: string, value: string | null) => {
      if (m.get(k) !== expected) return false;
      if (value === null) m.delete(k); else m.set(k, value);
      return true;
    },
    incr: async (k: string) => { const n = Number(m.get(k) ?? 0) + 1; m.set(k, String(n)); return n; },
    list: async () => ({ keys: [...m.keys()].map((name) => ({ name })), list_complete: true }),
    ttl: async (_key: string): Promise<number | null> => null,
    m,
  };
}

const req = (path: string, body: unknown, ip = '203.0.113.7') =>
  new Request(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': ip } });

type Env = Record<string, unknown> & { AUTH_CODES: ReturnType<typeof kv> };
let brokerJwk = '';
async function baseEnv(): Promise<Env> {
  if (!brokerJwk) brokerJwk = JSON.stringify(await crypto.subtle.exportKey('jwk', (await generateBrokerKeypair('ES256')).privateKey));
  return { AUTH_CODES: kv(), DEMO_SSO_AUD: 'demo-sso', BROKER_PRIVATE_JWK: brokerJwk, BROKER_KID: 'test-broker', ALLOWED_ISSUER_HOSTS: HOST, RPC_URL: 'http://localhost:0' };
}

/** The challenge service as the Home's binding sees it, with switches for the ways it can fail. */
async function service(over: { agentInReceipt?: string; estate?: string } = {}) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const publicKey = { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } as MailboxReceiptKey;
  const mailed: string[] = [];
  const challenge = createMailboxChallenge(
    { estate: over.estate ?? ESTATE, origin: ORIGIN, audience: AUDIENCE, publicKey, commitmentKey: new Uint8Array(32).fill(3) },
    {
      storage: memoryMailboxChallengeStorage(), now: () => Math.floor(Date.now() / 1000),
      random: (n) => crypto.getRandomValues(new Uint8Array(n)),
      mail: { send: async (m) => void mailed.push(m.code) },
      signer: webCryptoMailboxSigner(pair.privateKey),
    },
  );
  const state = { down: false, bindDown: false, starts: 0, binds: 0, checks: [] as Array<{ agent: string | null }> };
  const binding: Pick<MailboxChallengeService, 'start' | 'check' | 'bind'> = {
    async start(input) { state.starts++; if (state.down) throw Error('service binding failed'); return challenge.start(input); },
    async check(input) {
      state.checks.push({ agent: input.agent });
      if (state.down) throw Error('service binding failed');
      return challenge.check({ ...input, agent: input.agent === null ? null : over.agentInReceipt ?? input.agent });
    },
    async bind(input) { state.binds++; if (state.bindDown) throw Error('service binding failed'); return challenge.bind({ ...input, agent: over.agentInReceipt ?? input.agent }); },
  };
  return { binding, publicKey, mailed, state };
}

type Service = Awaited<ReturnType<typeof service>>;
const bound = async (s: Service, pins: { key?: MailboxReceiptKey } = {}): Promise<Env> => ({
  ...(await baseEnv()),
  MAILBOX_CHALLENGE: s.binding,
  MAILBOX_RECEIPT_JWK: JSON.stringify(pins.key ?? s.publicKey),
  MAILBOX_RECEIPT_ESTATE: ESTATE, MAILBOX_RECEIPT_ORIGIN: ORIGIN, MAILBOX_RECEIPT_AUDIENCE: AUDIENCE,
});

const begin = (env: Env, ip?: string) => start({ request: req('/connect/email/start', { email: EMAIL }, ip), env } as never);
const answer = (env: Env, otp: string) => verify({ request: req('/connect/email/verify', { email: EMAIL, otp }), env } as never);
const keys = (env: Env, prefix: string) => [...env.AUTH_CODES.m.keys()].filter((k) => k.startsWith(prefix));
const wrong = (code: string) => (code === '000000' ? '000001' : '000000');

beforeEach(() => {
  sent.length = 0;
  kms.calls = 0;
  kms.answer = { ok: true, agentId: AGENT };
});

describe('sign-in with the mailbox challenge binding', () => {
  it('start forwards to the service: this server makes no code, stores none and mails nothing itself', async () => {
    const s = await service();
    const env = await bound(s);
    const r = await begin(env);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, delivery: 'sent' });
    expect(s.mailed).toHaveLength(1);
    expect(sent).toHaveLength(0);
    expect(keys(env, 'emailotp:')).toHaveLength(0);
    const everything = JSON.stringify([...env.AUTH_CODES.m]);
    expect(everything).not.toContain(s.mailed[0]!);
    expect(everything).not.toContain(EMAIL);
    expect(env.AUTH_CODES.m.get(`mailbox-challenge:${await emailHash(EMAIL)}`)).toBe(JSON.stringify({ aud: 'demo-sso' }));
  });

  it('start keeps the rate limits where they were: the sixth code in an hour is refused before the service is asked', async () => {
    const s = await service();
    const env = await bound(s);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await begin(env, `198.51.100.${i}`)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(s.state.starts).toBe(5);
  });

  it('start refuses when the service fails, and when the pins are missing it never asks the service', async () => {
    const s = await service();
    const env = await bound(s);
    s.state.down = true;
    const r = await begin(env);
    expect(r.status).toBe(502);
    expect(sent).toHaveLength(0);
    expect(keys(env, 'emailotp:')).toHaveLength(0);
    expect(keys(env, 'mailbox-challenge:')).toHaveLength(0);

    const unpinned = { ...(await bound(s)), MAILBOX_RECEIPT_JWK: undefined };
    const before = s.state.starts;
    expect((await begin(unpinned)).status).toBe(503);
    expect(s.state.starts).toBe(before);
    expect(sent).toHaveLength(0);
  });

  it('a correct code resolves the agent first, verifies the receipt, then mints the session and keeps the receipt server-side', async () => {
    const s = await service();
    const env = await bound(s);
    await begin(env);
    const r = await answer(env, s.mailed[0]!);
    expect(r.status).toBe(200);
    const body = await r.json() as { status: string; token: string; custody: boolean };
    expect(body).toMatchObject({ status: 'issued', via: 'email', custody: true });
    expect(body.token.split('.')).toHaveLength(3);
    // The agent was resolved before the service was asked, and the service was asked about that agent.
    expect(kms.calls).toBe(1);
    expect(s.state.checks).toEqual([{ agent: AGENT }]);
    // The receipt is in this server's store for that agent, and nowhere a script can read.
    const jws = await readMailboxReceipt(env.AUTH_CODES, env as never, AGENT);
    expect(jws).toBeTruthy();
    const v = await verifyMailboxReceipt(jws!, { key: s.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: Math.floor(Date.now() / 1000) });
    expect(v.ok).toBe(true);
    expect(JSON.stringify(body)).not.toContain(jws!);
    expect(r.headers.get('set-cookie') ?? '').not.toContain(jws!);
    expect(await readMailboxReceipt(env.AUTH_CODES, env as never, OTHER_AGENT)).toBeNull();
    expect(await readMailboxReceipt(env.AUTH_CODES, env as never, AGENT, Math.floor(Date.now() / 1000) + 301)).toBeNull();
    expect(keys(env, 'mailbox-challenge:')).toHaveLength(0);
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBe(AGENT);
    // Single use: the same code does nothing a second time.
    expect((await answer(env, s.mailed[0]!)).status).toBe(400);
  });

  it('binding present + service error ⇒ sign-in refused, no session', async () => {
    const s = await service();
    const env = await bound(s);
    await begin(env);
    s.state.down = true;
    const r = await answer(env, s.mailed[0]!);
    expect(r.status).toBe(503);
    const body = await r.json() as Record<string, unknown>;
    expect(body.token).toBeUndefined();
    expect(body.status).toBeUndefined();
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);
    expect(keys(env, 'recognition:')).toHaveLength(0);
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
  });

  it('binding present ⇒ a code left in this server\'s store is never accepted, whatever the service does', async () => {
    const s = await service();
    const env = await bound(s);
    await begin(env);
    await env.AUTH_CODES.put(`emailotp:${await emailHash(EMAIL)}`, JSON.stringify({ code: '424242', aud: 'demo-sso', attempts: 0 }));
    expect((await answer(env, '424242')).status).toBe(400); // the service says wrong code
    s.state.down = true;
    const r = await answer(env, '424242');
    expect(r.status).toBe(503);
    expect((await r.json() as Record<string, unknown>).token).toBeUndefined();
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
  });

  it('a wrong code is refused, counted against the address, and writes nothing', async () => {
    const s = await service();
    const env = await bound(s);
    await begin(env);
    const r = await answer(env, wrong(s.mailed[0]!));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'incorrect code' });
    const hash = await emailHash(EMAIL);
    expect(env.AUTH_CODES.m.get(`signin-limit:failPerAddressHour:${hash}`)).toBe('1');
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
    expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);
    for (let i = 0; i < 3; i++) expect((await answer(env, wrong(s.mailed[0]!))).status).toBe(400);
    expect((await answer(env, wrong(s.mailed[0]!))).status).toBe(429); // the fifth
    expect((await answer(env, s.mailed[0]!)).status).toBe(400); // the right code no longer opens anything
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
  });

  it('a receipt for another agent, another estate or under another key refuses the sign-in', async () => {
    for (const [s, pins] of [
      [await service({ agentInReceipt: OTHER_AGENT }), {}],
      [await service({ estate: 'other-estate' }), {}],
      [await service(), { key: (await service()).publicKey }],
    ] as Array<[Service, { key?: MailboxReceiptKey }]>) {
      const env = await bound(s, pins);
      await begin(env);
      const r = await answer(env, s.mailed[0]!);
      expect(r.status).toBe(503);
      expect((await r.json() as Record<string, unknown>).token).toBeUndefined();
      expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);
      expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
    }
  });

  it('a verify with no challenge in flight asks neither the custody service nor the challenge service', async () => {
    const s = await service();
    const env = await bound(s);
    const r = await answer(env, '123456');
    expect(r.status).toBe(400);
    expect(kms.calls).toBe(0);
    expect(s.state.checks).toHaveLength(0);
  });

  /** A first-time person types the code before any agent exists; then signs up, and that route answers through withRecognition. */
  async function firstTime(s: Service, env: Env) {
    kms.answer = { ok: false, reason: 'custody not configured' };
    await begin(env);
    const r = await answer(env, s.mailed[0]!);
    const setCookie = r.headers.get('set-cookie') ?? '';
    const cookie = setCookie.split(';')[0]!;
    const signUp = (agent: string, cookies = cookie) => withRecognition(
      new Response(JSON.stringify({ status: 'issued' }), { status: 200 }),
      { request: new Request(`${ORIGIN}/connect/passkey`, { method: 'POST', headers: { cookie: cookies } }), env: env as never },
      { sub: agent, principal: { kind: 'passkey' }, assurance: 'onchain-confirmed', ttlSeconds: 3600 },
    );
    return { r, setCookie, cookie, signUp };
  }

  it('first-time person: one code, receipt bound after the agent is created', async () => {
    const s = await service();
    const env = await bound(s);
    const { r, setCookie, cookie, signUp } = await firstTime(s, env);
    // Verify: the code is confirmed with no agent; the client is told to onboard and is told nothing else.
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ status: 'bootstrap', via: 'email', email: EMAIL });
    expect(s.state.checks).toEqual([{ agent: null }]);
    expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);
    // The handle is in this server's store under the hash of an opaque id; the browser holds only the id, HttpOnly.
    const [held] = keys(env, 'mailbox-confirmation:');
    const kept = JSON.parse(env.AUTH_CODES.m.get(held!)!) as { address: string; confirmation: string; checkedAt: number };
    expect(Object.keys(kept).sort()).toEqual(['address', 'checkedAt', 'confirmation']);
    expect(setCookie).toMatch(/^__Secure-ap_mailbox=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax; Secure/);
    expect(setCookie).not.toContain(kept.confirmation);
    expect(text).not.toContain(kept.confirmation);
    expect(held).not.toContain(cookie.split('=')[1]!);
    // The agent now exists: the sign-up route proves a credential and the confirmation becomes the receipt.
    const signed = await signUp(AGENT);
    expect(signed.status).toBe(200);
    expect(s.state.binds).toBe(1);
    const jws = await readMailboxReceipt(env.AUTH_CODES, env as never, AGENT);
    const v = await verifyMailboxReceipt(jws!, { key: s.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: Math.floor(Date.now() / 1000) });
    if (!v.ok) throw Error(v.reason);
    expect(v.receipt.checkedAt).toBe(kept.checkedAt); // the original check time: the window is not extended
    expect(keys(env, 'mailbox-confirmation:')).toHaveLength(0);
    expect(signed.headers.getSetCookie().some((c) => c.startsWith('__Secure-ap_mailbox=; Max-Age=0'))).toBe(true);
    expect(signed.headers.getSetCookie().join('\n')).not.toContain(jws!);
    expect(await signed.text()).not.toContain(jws!);
    // Once: the same cookie binds nothing for another agent.
    await signUp(OTHER_AGENT);
    expect(s.state.binds).toBe(1);
    expect(await readMailboxReceipt(env.AUTH_CODES, env as never, OTHER_AGENT)).toBeNull();
  });

  it('first-time person: a bind that fails, or a receipt that does not verify, still lets the sign-up complete with no receipt', async () => {
    const down = await service();
    const env = await bound(down);
    const first = await firstTime(down, env);
    down.state.bindDown = true;
    const signed = await first.signUp(AGENT);
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ status: 'issued' });
    expect(signed.headers.getSetCookie().some((c) => c.startsWith('__Secure-ap_sid='))).toBe(true); // recognition still set
    expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);
    expect(keys(env, 'mailbox-confirmation:')).toHaveLength(0);

    const lying = await service({ agentInReceipt: OTHER_AGENT });
    const env2 = await bound(lying);
    const second = await firstTime(lying, env2);
    expect((await second.signUp(AGENT)).status).toBe(200);
    expect(lying.state.binds).toBe(1);
    expect(keys(env2, 'mailbox-receipt:')).toHaveLength(0);

    // A browser with no confirmation cookie, or an unknown one, asks the service nothing.
    const none = await service();
    const env3 = await bound(none);
    const third = await firstTime(none, env3);
    expect((await third.signUp(AGENT, '')).status).toBe(200);
    expect((await third.signUp(AGENT, '__Secure-ap_mailbox=unknown')).status).toBe(200);
    expect(none.state.binds).toBe(0);
  });
});

describe('a signed-in person verifies an email (the link path)', () => {
  // A person who signed in with a passkey holds no receipt. Their session on the same two routes runs the estate's
  // challenge for THEIR agent, so the receipt it leaves is one an issuance request from that session can present.
  const PASSKEY_AGENT = 'eip155:34348:0x' + 'ef'.repeat(20);
  async function passkeySession(env: Env, sub = PASSKEY_AGENT): Promise<string> {
    const { getServer } = await import('../_lib/server-broker');
    const { signer } = await getServer(env as never);
    return mintAgentSession({ sub: sub as never, principal: { kind: 'passkey', id: '0x' + '11'.repeat(32), assurance: 'onchain-confirmed', role: 'custody-grade' },
      assurance: 'onchain-confirmed', aud: 'demo-sso', iss: ORIGIN, ttlSeconds: 600 }, signer);
  }
  const signedIn = (path: string, body: unknown, token: string) =>
    new Request(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': '203.0.113.9', authorization: `Bearer ${token}` } });

  it('the code is checked for the session’s agent, the receipt is kept for that agent, and no new session is minted', async () => {
    const s = await service();
    const env = await bound(s);
    const token = await passkeySession(env);
    expect(await readMailboxReceipt(env.AUTH_CODES, env as never, PASSKEY_AGENT)).toBeNull();
    expect((await start({ request: signedIn('/connect/email/start', { email: EMAIL }, token), env } as never)).status).toBe(200);
    const r = await verify({ request: signedIn('/connect/email/verify', { email: EMAIL, otp: s.mailed[0]! }, token), env } as never);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'linked', via: 'email' });
    // The challenge service was asked about the signed-in agent, never the address's own home.
    expect(s.state.checks).toEqual([{ agent: PASSKEY_AGENT }]);
    expect(kms.calls).toBe(0);
    const jws = await readMailboxReceipt(env.AUTH_CODES, env as never, PASSKEY_AGENT);
    expect(jws).toBeTruthy();
    const v = await verifyMailboxReceipt(jws!, { key: s.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: PASSKEY_AGENT, now: Math.floor(Date.now() / 1000) });
    expect(v.ok).toBe(true);
    expect(await readMailboxReceipt(env.AUTH_CODES, env as never, AGENT)).toBeNull();
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBe(PASSKEY_AGENT);
    expect(r.headers.get('set-cookie')).toBeNull();
  });

  it('a wrong code, a failed service or a receipt for another agent links nothing and keeps no receipt', async () => {
    const s = await service();
    const env = await bound(s);
    const token = await passkeySession(env);
    await start({ request: signedIn('/connect/email/start', { email: EMAIL }, token), env } as never);
    const bad = await verify({ request: signedIn('/connect/email/verify', { email: EMAIL, otp: wrong(s.mailed[0]!) }, token), env } as never);
    expect(bad.status).toBe(400);
    s.state.down = true;
    expect((await verify({ request: signedIn('/connect/email/verify', { email: EMAIL, otp: s.mailed[0]! }, token), env } as never)).status).toBe(503);
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
    expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);

    const other = await service({ agentInReceipt: OTHER_AGENT });
    const env2 = await bound(other);
    const token2 = await passkeySession(env2);
    await start({ request: signedIn('/connect/email/start', { email: EMAIL }, token2), env: env2 } as never);
    expect((await verify({ request: signedIn('/connect/email/verify', { email: EMAIL, otp: other.mailed[0]! }, token2), env: env2 } as never)).status).toBe(503);
    expect(await readEmailFacet(env2.AUTH_CODES, EMAIL)).toBeNull();
    expect(keys(env2, 'mailbox-receipt:')).toHaveLength(0);
  });
});

describe('sign-in without the binding', () => {
  it('binding absent ⇒ unchanged: the code is made here, kept in this store for 600 s, mailed by this server, and opens the session', async () => {
    const env = await baseEnv();
    const puts: Array<{ key: string; ttl?: number }> = [];
    const put = env.AUTH_CODES.put;
    env.AUTH_CODES.put = async (k: string, v: string, o?: { expirationTtl?: number }) => { puts.push({ key: k, ttl: o?.expirationTtl }); return put(k, v); };
    const r = await begin(env);
    expect(await r.json()).toEqual({ ok: true, delivery: 'sent' });
    expect(sent).toHaveLength(1);
    const key = `emailotp:${await emailHash(EMAIL)}`;
    expect(JSON.parse(env.AUTH_CODES.m.get(key)!)).toEqual({ code: sent[0]!.code, aud: 'demo-sso', attempts: 0 });
    expect(puts).toEqual([{ key, ttl: 600 }]);
    expect(keys(env, 'mailbox-')).toHaveLength(0);

    const bad = await answer(env, wrong(sent[0]!.code));
    expect(bad.status).toBe(400);
    expect(JSON.parse(env.AUTH_CODES.m.get(key)!).attempts).toBe(1);

    const ok = await answer(env, sent[0]!.code);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'issued', via: 'email', custody: true });
    expect(env.AUTH_CODES.m.has(key)).toBe(false);
    expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBe(AGENT);
    expect(keys(env, 'mailbox-')).toHaveLength(0);
    expect(await readMailboxReceipt(env.AUTH_CODES, env as never, AGENT)).toBeNull();
    expect(ok.headers.getSetCookie().some((c) => c.includes('ap_mailbox'))).toBe(false);
  });

  it('binding absent ⇒ the receipt pins alone switch nothing on', async () => {
    const s = await service();
    const env = { ...(await bound(s)), MAILBOX_CHALLENGE: undefined };
    await begin(env);
    expect(s.state.starts).toBe(0);
    expect(sent).toHaveLength(1);
    expect((await answer(env, sent[0]!.code)).status).toBe(200);
    expect(s.state.checks).toHaveLength(0);
  });
});

describe('spec 470 private return by email', () => {
  const returning = (env: Env, otp: string, expected: string) => {
    const request = req('/connect/email/verify', { email: EMAIL, otp });
    request.headers.set('x-home-return', expected);
    return verify({ request, env } as never);
  };
  for (const path of ['mailbox', 'legacy'] as const) {
    it(path + ' requires a correct code and existing address before opening the requested agent', async () => {
      const svc = await service();
      const env = path === 'mailbox' ? await bound(svc) : await baseEnv();
      const nextCode = async () => {
        expect((await begin(env)).status).toBe(200);
        return path === 'mailbox' ? svc.mailed.at(-1)! : sent.at(-1)!.code;
      };
      const code = await nextCode();
      expect((await returning(env, wrong(code), AGENT)).status).toBe(400);
      expect((await returning(env, code, AGENT)).status).toBe(409);
      expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBeNull();
      expect(keys(env, 'recognition:')).toHaveLength(0);
      expect(keys(env, 'mailbox-receipt:')).toHaveLength(0);
      expect(keys(env, 'mailbox-confirmation:')).toHaveLength(0);
      // A deliberate ordinary sign-in establishes the account for this test.
      expect((await answer(env, await nextCode())).status).toBe(200);
      const refused = await returning(env, await nextCode(), OTHER_AGENT);
      expect(refused.status).toBe(409);
      expect(refused.headers.get('set-cookie')).toBeNull();
      expect(await refused.json()).not.toHaveProperty('token');
      expect(await readEmailFacet(env.AUTH_CODES, EMAIL)).toBe(AGENT);
      for (const expected of [AGENT, 'existing']) {
        const r = await returning(env, await nextCode(), expected);
        expect(r.status).toBe(200);
        expect(await r.json()).toMatchObject({ status: 'issued', via: 'email', custody: true });
      }
    });
  }
});

describe('private email sign-in', () => {
  async function privateHome(challenge = false, explicit = false) {
    const s = await service();
    const env = challenge ? await bound(s) : await baseEnv();
    const gate = {
      state: vi.fn(async () => 'absent'),
      open: vi.fn(async (q: PrivateAgentLogin): Promise<unknown> => ({
        agent:q.agent, session:'0x' + '34'.repeat(32), method:'email', expires:Math.floor(Date.now()/1000)+120,
      })),
    };
    env.PRIVATE_AGENT_GATE = gate;
    const request = (path: string, body: object, mode = explicit, origin = ORIGIN) => {
      const r = req(path,body);
      r.headers.set('origin',origin);
      r.headers.set('content-type','application/json');
      if (mode) r.headers.set('x-home-private','reserved-v1');
      return {request:r,env} as never;
    };
    const send = async () => {
      expect((await start(request('/connect/email/start',{email:EMAIL}))).status).toBe(200);
      return challenge ? s.mailed.at(-1)! : sent.at(-1)!.code;
    };
    const check = (otp: string, mode = explicit, origin = ORIGIN) =>
      verify(request('/connect/email/verify',{email:EMAIL,otp},mode,origin));
    const returning = (otp: string, expected: string) => {
      const ctx = request('/connect/email/verify',{email:EMAIL,otp}) as {request:Request};
      ctx.request.headers.set('x-home-return',expected);
      return verify(ctx as never);
    };
    return { env,gate,send,check,returning,request, lastCode:()=>challenge?s.mailed.at(-1)!:sent.at(-1)!.code };
  }

  async function fullHome(challenge: boolean) {
    const f = await privateHome(challenge, true);
    const agent = AGENT.split(':')[2]!;
    const active = '0x'+'56'.repeat(32);
    f.gate.state.mockResolvedValue('reserved');
    const act = vi.fn(async (q: {command:{action:string}}):Promise<unknown> => q.command.action === 'logout'
      ? {action:'logout'} : {action:'summary',agent,chainId:34348,method:'email',expires:Math.floor(Date.now()/1000)+120,grants:[]});
    Object.assign(f.gate,{act});
    const setup = (otp?:string, headers:Record<string,string>={}) => {
      const c = f.request(otp ? '/connect/email/verify' : '/connect/email/start',{email:EMAIL,otp}) as {request:Request};
      for (const [k,v] of Object.entries({'x-home-setup':'deploy-v1','x-home-agent':agent,cookie:'__Host-ap-private='+agent+'.'+active,...headers})) c.request.headers.set(k,v);
      return c as never;
    };
    const beginSetup = async () => {
      expect((await start(setup())).status).toBe(200);
      expect(JSON.stringify([...f.env.AUTH_CODES.m])).not.toContain(active);
      return f.lastCode();
    };
    return {...f,act,setup,beginSetup,agent};
  }
  for (const challenge of [true,false]) it('binds full Home to the private session, fresh code and approved actor',async()=>{
    const {gate,env,setup,send,check,beginSetup,agent,act} = await fullHome(challenge);
    expect((await verify(setup(await send()))).status).toBe(403);
    const code=await beginSetup();
    expect((await check(code)).status).toBe(403);
    expect((await check(code,false)).status).toBe(403);
    for(const headers of [{'x-home-agent':OTHER_AGENT.split(':')[2]!},{cookie:'__Host-ap-private='+agent+'.0x'+'23'.repeat(32)},
      {'x-home-return':'existing'},{authorization:'Bearer invalid'},{'x-home-setup':'unknown'},{cookie:''}] as Record<string,string>[])
      expect((await verify(setup(code,headers))).status).toBe(403);
    expect(gate.open).not.toHaveBeenCalled();
    expect(await readEmailFacet(env.AUTH_CODES,EMAIL)).toBeNull();
    const accepted = await verify(setup(code));
    expect(await accepted.json()).toMatchObject({status:'issued',setup:true,agent,custody:true,via:'email',token:expect.any(String)});
    expect(gate.open).toHaveBeenCalledOnce();
    expect(act).toHaveBeenCalledWith(expect.objectContaining({session:'0x'+'34'.repeat(32),command:{action:'logout'}}));
    expect(await readEmailFacet(env.AUTH_CODES,EMAIL)).toBe(AGENT);
    if(challenge) expect(await readMailboxReceipt(env.AUTH_CODES,env as never,AGENT)).toBeTruthy();
    expect((await verify(setup(code))).ok).toBe(false);
  });
  it('never hands off an unapproved agent, a lost session, a missing reservation or a refused proof',async()=>{
    const {env,gate,act,setup,beginSetup} = await fullHome(true);
    const code=await beginSetup();
    act.mockResolvedValueOnce(null);
    expect((await verify(setup(code))).status).toBe(403);
    kms.answer={ok:true,agentId:OTHER_AGENT};
    expect((await verify(setup(code))).status).toBe(403);
    kms.answer={ok:true,agentId:AGENT};
    gate.state.mockResolvedValueOnce('absent');
    expect((await verify(setup(await beginSetup()))).status).toBe(403);
    expect(gate.open).not.toHaveBeenCalled();
    gate.open.mockResolvedValueOnce(null);
    expect((await verify(setup(await beginSetup()))).status).toBe(403);
    expect(await readEmailFacet(env.AUTH_CODES,EMAIL)).toBeNull();
    expect(keys(env,'mailbox-receipt:')).toEqual([]);
    expect(keys(env,'recognition:')).toEqual([]);
  });

  for (const challenge of [false,true]) for (const explicit of [false,true]) {
    it(`${challenge ? 'mailbox' : 'KV'} code opens only a restricted ${explicit ? 'selected' : 'default'} session once`, async () => {
      const {env,gate,send,check} = await privateHome(challenge,explicit);
      const code = await send(), hash = await emailHash(EMAIL);
      expect((await check(code,!explicit)).ok).toBe(false);
      expect((await check(code,explicit,'https://another.example.test')).ok).toBe(false);
      expect((await check(wrong(code))).ok).toBe(false);
      expect(gate.open).not.toHaveBeenCalled();
      const r = await check(code);
      expect(await r.json()).toEqual({status:'reserved',agent:AGENT.split(':')[2]});
      expect(r.headers.get('set-cookie')).toMatch(/^__Host-ap-private=.*HttpOnly; SameSite=Strict/);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(gate.open).toHaveBeenCalledExactlyOnceWith({iss:ORIGIN,aud:'demo-sso',chainId:34348,
        agent:AGENT.split(':')[2],proof:{kind:'email',hash,rotation:0,nonce:expect.stringMatching(/^0x[a-f0-9]{64}$/)}});
      expect((await check(code)).ok).toBe(false);
      expect(keys(env,'otp-tries:')).toEqual([]);
      expect(gate.open).toHaveBeenCalledOnce();
      for (const prefix of ['owner:','facet:','mailbox-receipt:','mailbox-confirmation:']) expect(keys(env,prefix)).toEqual([]);
    });
  }

  for (const challenge of [true,false]) it('can return only to an existing reservation with the same code path',async()=>{
    const {env,gate,send,returning} = await privateHome(challenge);
    expect((await returning(await send(),'existing')).status).toBe(409);
    gate.state.mockResolvedValue('reserved');
    expect((await returning(await send(),OTHER_AGENT)).status).toBe(409);
    expect(gate.open).not.toHaveBeenCalled();
    for (const expected of ['existing',AGENT]) {
      const result = await returning(await send(),expected);
      expect(await result.json()).toEqual({status:'reserved',agent:AGENT.split(':')[2]});
    }
    gate.state.mockResolvedValue('unavailable');
    expect((await returning(await send(),'existing')).status).toBe(403);
    expect(gate.open).toHaveBeenCalledTimes(2);
    for (const prefix of ['otp-tries:','owner:','facet:','mailbox-receipt:','mailbox-confirmation:'])
      expect(keys(env,prefix)).toEqual([]);
  });

  it('preserves deployed email sign-in on a configured Home', async () => {
    const {env,gate,send,check} = await privateHome(true);
    gate.state.mockResolvedValue('deployed');
    const r = await check(await send());
    expect(await r.json()).toMatchObject({status:'issued',token:expect.any(String),custody:true});
    expect(gate.open).not.toHaveBeenCalled();
    expect(await readEmailFacet(env.AUTH_CODES,EMAIL)).toBe(AGENT);
    expect(keys(env,'mailbox-receipt:')).toHaveLength(1);
  });

  it('refuses a gate outage, a denied opening, a switched facet or an invalid KMS response', async () => {
    const {env,gate,send,check} = await privateHome();
    const hash = await emailHash(EMAIL);
    gate.state.mockResolvedValueOnce('unavailable');
    expect((await check(await send())).status).toBe(403);
    gate.open.mockResolvedValueOnce(null);
    expect((await check(await send())).status).toBe(403);
    expect(gate.open).toHaveBeenCalledOnce();
    env.AUTH_CODES.m.set('rotation:email#'+hash,'invalid');
    expect((await check(await send())).status).toBe(403);
    env.AUTH_CODES.m.delete('rotation:email#'+hash);
    env.AUTH_CODES.m.set('facet:email:'+hash,JSON.stringify([AGENT,OTHER_AGENT].map(agent=>({agent,ref:'kv-email',assurance:'asserted'}))));
    expect((await check(await send())).status).toBe(403);
    env.AUTH_CODES.m.delete('facet:email:'+hash);
    kms.answer = { ok:true,agentId:AGENT.replace('34348','1') };
    expect((await check(await send())).status).toBe(403);
    expect(gate.open).toHaveBeenCalledOnce();
    expect(keys(env,'owner:')).toEqual([]);
  });

  it('does not bootstrap when KMS is unavailable', async () => {
    const {env,gate,send,check} = await privateHome();
    kms.answer = { ok:false,reason:'unavailable' };
    expect((await check(await send())).status).toBe(403);
    expect(gate.open).not.toHaveBeenCalled();
    expect(keys(env,'owner:')).toEqual([]);
  });

  it('never uses a linked email or reinterprets a private code when the binding disappears', async () => {
    const {env,gate,send,check} = await privateHome(false,true);
    const hash = await emailHash(EMAIL);
    env.AUTH_CODES.m.set('facet:email:'+hash,JSON.stringify([{agent:OTHER_AGENT,ref:'kv-email',assurance:'asserted'}]));
    expect((await check(await send())).status).toBe(403);
    const code = await send();
    delete env.PRIVATE_AGENT_GATE;
    expect((await check(code)).status).toBe(403);
    expect((await check(code,false)).status).toBe(403);
    expect(gate.open).not.toHaveBeenCalled();
    expect(await readEmailFacet(env.AUTH_CODES,EMAIL)).toBe(OTHER_AGENT);
  });
});
