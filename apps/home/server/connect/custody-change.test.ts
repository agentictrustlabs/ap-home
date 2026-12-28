// Spec 470. Real broker keys and sessions, only local test provider and chain answers.
import { afterEach, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import { custodyChangeGuard } from '../_lib/custody-change';
import { markLoginStart } from '../_lib/recognition';
import { getServer, type FnContext } from '../_lib/server-broker';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';
import { phoneHash, recordEmailFacet, recordPhoneFacet } from '../../src/lib/kv-indexer';
import { onRequestPost as rotate } from '../oidc/google/rotate';
import { onRequestGet as google } from '../oidc/google/callback';
import { onRequestGet as youVersion } from '../oidc/youversion/callback';
import { onRequestPost as unlinkEmail } from './email-unlink';
import { onRequestPost as unlinkPhone } from './phone-unlink';
import { onRequestPost as phoneVerify } from './phone-verify';
import { onRequestPost as enroll } from './enroll';
import { onRequestPost as claim } from './passkey-claim';
import { onRequestPost as link } from './passkey-link';
import { onRequestPost as requestLink } from './link-request';

vi.mock('@agenticprimitives/connect-auth/google', async original => ({
  ...await original<typeof import('@agenticprimitives/connect-auth/google')>(),
  completeLogin: async () => ({ ok: true, principal: { iss: 'https://accounts.google.com', sub: 'provider-id' } }),
}));
vi.mock('../oidc/youversion/login', async original => ({
  ...await original<typeof import('../oidc/youversion/login')>(),
  completeLogin: async ({ attempts, returnedState }: { attempts: { take(s: string): Promise<unknown> }; returnedState: string }) => {
    await attempts.take(returnedState);
    return { ok: true, principal: { iss: 'https://youversion.example.test', sub: 'provider-id' } };
  },
}));

const origin = 'https://home.example.test', rpcUrl = 'https://chain.example.test', kms = 'https://runtime.example.test';
const agent = '0x2222222222222222222222222222222222222222';
const custodian = '0x3333333333333333333333333333333333333333';
const person = toCanonicalAgentId(CHAIN_ID, agent);
const email = 'owner@example.test', phone = '+13125550123';
const digest = '0x' + '12'.repeat(32);
const rotationKey = 'rotation:https://accounts.google.com#owner';
const tag = { blockHash: digest, requireCanonical: true };
const truth = '0x' + '1'.padStart(64, '0');
const hex = (n: number) => '0x' + n.toString(16);
afterEach(() => { vi.unstubAllGlobals(); });

async function open() {
  const state = {
    code: '0x', chain: hex(CHAIN_ID), current: true, held: true, age: 0, down: false,
  };
  const rows = new Map<string, string>();
  const kv = {
    get: async (k: string) => rows.get(k) ?? null,
    createIfAbsent: async (k: string, v: string) => {
      if (rows.has(k)) return false;
      rows.set(k, v);
      return true;
    },
    put: async (k: string, v: string) => { rows.set(k, v); },
    delete: async (k: string) => { rows.delete(k); },
    take: async (k: string) => { const v = rows.get(k); rows.delete(k); return v ?? null; },
    incr: async (k: string) => { const n = Number(rows.get(k) ?? '0') + 1; rows.set(k, String(n)); return n; },
  };
  const env = {
    AUTH_CODES: kv, A2A_CUSTODY_URL: kms, DEMO_SSO_AUD: 'demo-sso',
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', (await generateBrokerKeypair('ES256')).privateKey)),
    BROKER_KID: 'test-key', ALLOWED_ISSUER_HOSTS: 'home.example.test', RPC_URL: rpcUrl,
    GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', GOOGLE_REDIRECT_URI: origin + '/oidc/google/callback',
    YOUVERSION_CLIENT_ID: 'test', YOUVERSION_REDIRECT_URI: origin + '/oidc/youversion/callback',
  } as unknown as FnContext['env'];
  const { signer } = await getServer(env);
  const token = await mintAgentSession({
    sub: person, principal: { kind: 'oidc', id: 'https://accounts.google.com#owner',
      assurance: 'onchain-confirmed', role: 'custody-grade' },
    assurance: 'onchain-confirmed', aud: 'demo-sso', iss: origin, ttlSeconds: 600, rotation: 0,
  }, signer);
  const calls: { method: string; params: unknown[] }[] = [];
  const fetchMock = vi.fn(async (raw: string | Request, opts?: RequestInit) => {
    const url = raw instanceof Request ? raw.url : String(raw);
    if (url === kms + '/auth/csrf') return Response.json({ token: 'csrf' });
    if (url === kms + '/custody/oidc/custodian') return Response.json({ ok: true, custodian });
    if (new URL(url).origin !== rpcUrl || state.down) throw Error('no network');
    const q = JSON.parse(String(opts?.body ?? (raw instanceof Request ? await raw.text() : '')));
    calls.push(q);
    let result: unknown;
    if (q.method === 'eth_chainId') result = state.chain;
    else if (q.method === 'eth_getBlockByNumber') result = {
      number: '0x2', hash: digest, timestamp: hex(Math.floor(Date.now() / 1000) - state.age),
    };
    else if (q.method === 'eth_getCode') result = state.code;
    else if (q.method === 'eth_call') {
      if (q.params[0].data === '0xb0d691fe')
        result = '0x' + (state.current ? CONTRACTS.entryPoint : custodian).slice(2).padStart(64, '0');
      else result = state.held ? truth : '0x' + '0'.repeat(64);
    } else throw Error('unexpected RPC');
    return Response.json({ jsonrpc: '2.0', id: q.id, result });
  });
  vi.stubGlobal('fetch', fetchMock);
  const send = (route: typeof rotate, body: object = {}, session = token) => route({
    env, request: new Request(origin + '/test', { method: 'POST', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + session, 'x-real-ip': '192.0.2.1' } }),
  });
  async function callback(complete: typeof google) {
    const state = crypto.randomUUID();
    rows.set('oidc:' + state, JSON.stringify({ linkToken: token, aud: 'demo-sso', nonce: 'n', codeVerifier: 'v' }));
    const marked = await markLoginStart(new Response(), { env, request: new Request(origin) }, state);
    const cookie = marked.headers.get('set-cookie')!.split(';')[0]!;
    return complete({ env, request: new Request(origin + '/callback?code=fake&state=' + state, { headers: { cookie } }) });
  }
  return { state, env, send, rows, kv, fetchMock, calls, callback };
}

it('reads the configured chain and current account in the same canonical block, refusing ambiguous state', async () => {
  const f = await open();
  expect((await custodyChangeGuard(f.env, 'eip155:1:' + agent))?.status).toBe(403);
  expect(f.fetchMock).not.toHaveBeenCalled();
  const check = async () => (await custodyChangeGuard(f.env, person))?.status;
  expect(await check()).toBe(409);
  f.state.code = '0xef0100' + agent.slice(2);
  expect(await check()).toBe(409);
  f.state.code = '0xe';
  expect(await check()).toBe(503);
  f.state.code = '0x6001';
  f.state.current = false;
  expect(await check()).toBe(409);
  f.state.current = true;
  f.state.chain = '0x1';
  expect(await check()).toBe(503);
  f.state.chain = hex(CHAIN_ID);
  for (const age of [-30, 121]) {
    f.state.age = age;
    expect(await check()).toBe(503);
  }
  f.state.age = 0;
  f.state.down = true;
  expect(await check()).toBe(503);
  f.state.down = false;
  expect(await check()).toBeUndefined();
  for (const q of f.calls.filter(q => ['eth_call', 'eth_getCode'].includes(q.method))) expect(q.params[1]).toEqual(tag);
});

it('checks the authenticated current custodian and signed rotation before any counter write', async () => {
  const f = await open();
  expect((await f.send(rotate, {}, 'invalid')).status).toBe(401);
  expect(f.fetchMock).not.toHaveBeenCalled();
  expect((await f.send(rotate)).status).toBe(409);
  f.state.code = '0x6001';
  f.state.held = false;
  expect((await f.send(rotate)).status).toBe(403);
  expect(f.rows.has(rotationKey)).toBe(false);
  f.state.held = true;
  f.rows.set(rotationKey, 'bad');
  expect((await f.send(rotate)).status).toBe(409);
  expect(f.rows.get(rotationKey)).toBe('bad');
  f.rows.delete(rotationKey);
  expect(await (await f.send(rotate)).json()).toEqual({ ok: true, rotation: 1 });
  expect((await f.send(rotate)).status).toBe(409);
  expect(f.rows.get(rotationKey)).toBe('1');
});

it('guards device requests, passkey claims and secondary factors independently of the original on-chain checks', async () => {
  const f = await open();
  const passkey = { agent, credentialIdDigest: digest };
  const newDevice = { ...passkey, x: '10', y: '20', name: 'alice' };
  const enrollWallet = { kind: 'siwe-eoa', id: custodian, agent };
  for (const r of [f.send(link, passkey), f.send(claim, passkey), f.send(enroll, enrollWallet), f.send(requestLink, newDevice)])
    expect((await r).status).toBe(409);
  expect(f.rows.size).toBe(0);
  f.state.code = '0x6001';
  f.state.held = false;
  expect((await f.send(link, passkey)).status).toBe(409);
  expect((await f.send(enroll, enrollWallet)).status).toBe(403);
  expect(f.rows.size).toBe(0);
  f.state.held = true;
  expect((await f.send(link, passkey)).status).toBe(200);
  expect((await f.send(claim, passkey)).status).toBe(200);
  expect((await f.send(enroll, enrollWallet)).status).toBe(200);
  expect((await f.send(requestLink, newDevice)).status).toBe(200);
  expect(f.rows.has('facet:cred:passkey:' + digest)).toBe(true);
  expect([...f.rows.keys()].some(k => k.startsWith('linkreq:'))).toBe(true);
});

it.each([google, youVersion])('requires deployment before recording a social login link', async complete => {
  const f = await open();
  expect((await (await f.callback(complete)).json()).status).toBe('link_failed');
  expect(f.rows.size).toBe(0);
  f.state.code = '0x6001';
  expect((await (await f.callback(complete)).json()).status).toBe('linked');
  expect([...f.rows.keys()].some(k => k.startsWith('facet:oidc:'))).toBe(true);
});

it('refuses phone linking and channel removal while undeployed, retaining OTP consumption', async () => {
  const f = await open();
  const key = 'phoneverify:' + await phoneHash(phone);
  const confirm = () => {
    f.rows.set(key, JSON.stringify({ provider: 'dev', aud: 'demo-sso', attempts: 0, code: '123456' }));
    return f.send(phoneVerify, { phone, otp: '123456' });
  };
  expect((await confirm()).status).toBe(409);
  expect(f.rows.has(key)).toBe(false);
  expect([...f.rows.keys()].some(k => k.startsWith('facet:'))).toBe(false);
  await recordEmailFacet(f.kv, email, person);
  await recordPhoneFacet(f.kv, phone, person);
  const saved = [...f.rows];
  expect((await f.send(unlinkEmail, { value: email })).status).toBe(409);
  expect((await f.send(unlinkPhone, { value: phone })).status).toBe(409);
  expect([...f.rows]).toEqual(saved);
  f.state.code = '0x6001';
  expect((await confirm()).status).toBe(200);
  expect((await f.send(unlinkEmail, { value: email })).status).toBe(200);
  expect((await f.send(unlinkPhone, { value: phone })).status).toBe(200);
});
