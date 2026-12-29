// Spec 471 step 2. The Home's own part: whose session, which app, and what the app receives.
import { afterEach, expect, it, vi } from 'vitest';
import { generateBrokerKeypair } from '@agenticprimitives/connect';
import { APP_ACCESS_SECONDS, appAccessDigest } from '@ap-home/shared/app-access';
import { getServer, type Env } from '../_lib/server-broker';
import { personFromBearer } from '../_lib/person-bearer';
import { getClient as getCuratedClient } from '../../src/lib/oidc-clients';
import { CHAIN_ID } from '../../src/lib/chain';
import { onRequestPost as token } from '../token';
import { POST } from '../../app/connect/app-access/[operation]/route';

const makeEnv = vi.hoisted(() => vi.fn());
vi.mock('../../app/_lib/env', () => ({ makeEnv }));
afterEach(() => { makeEnv.mockReset(); });

const host = 'home.example.test', iss = 'https://' + host, agent = '0x' + 'ab'.repeat(20), session = '0x' + '37'.repeat(32), ref = '0x' + '45'.repeat(32);
const client = getCuratedClient('seed-bible-reader')!, key = client.ask_delegate!.toLowerCase(), redirect = client.redirect_uris[0]!;
const verifier = 'v'.repeat(64);
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64url');

async function fixture() {
  const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const params = { client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: 'openid agent profile', state: 's'.repeat(22),
    nonce: 'n'.repeat(22), code_challenge: challenge, code_challenge_method: 'S256', delegate: client.delegate, delegation_template: 'ask-as-me', mode: 'popup' };
  const path = (over: Record<string, string> = {}) => '/?' + new URLSearchParams({ ...params, ...over });
  const created = Math.floor(Date.now() / 1000), expires = created + APP_ACCESS_SECONDS;
  const grant = { profile: 'ap-reserved-app-access-v1', iss, chainId: CHAIN_ID, owner: agent, enrollment: ref, initializationDigest: ref, method: 'passkey',
    controller: null, client_id: client.client_id, app: key, folder: 'seed-bible', operations: ['record.read', 'record.save'], nonce: ref, created, expires };
  const replies: Record<string, unknown> = {
    prepare: { op: 'prepare', name: 'Seed Bible Reader', grant, digest: appAccessDigest(grant as never) },
    approve: { op: 'approve', ref, client_id: client.client_id, app: key, owner: agent, expires },
    continue: { op: 'continue', ref, client_id: client.client_id, app: key, owner: agent, expires },
    list: { op: 'list', owner: agent, apps: [] }, withdraw: { op: 'withdraw' },
  };
  const apps = vi.fn(async ({ command }: { command: { op: string } }) => replies[command.op]);
  const rows = new Map<string, string>();
  const env = {
    AUTH_CODES: { get: async (k: string) => rows.get(k) ?? null, put: async (k: string, v: string) => { rows.set(k, v); }, delete: async (k: string) => { rows.delete(k); } },
    PRIVATE_AGENT_GATE: { apps }, DEMO_SSO_AUD: 'demo-sso', ALLOWED_ISSUER_HOSTS: host, BROKER_KID: 'test-key',
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', (await generateBrokerKeypair('ES256')).privateKey)),
  } as unknown as Env;
  makeEnv.mockReturnValue(env);
  const send = (op: string, body: object, headers: Record<string, string> = {}, drop: string[] = []) => {
    const h = new Headers({ origin: iss, host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-home-private': 'reserved-v1',
      'x-home-agent': agent, cookie: `__Host-ap-private=${agent}.${session}`, ...headers });
    drop.forEach(k => h.delete(k));
    return POST(new Request(iss + '/connect/app-access/' + op, { method: 'POST', headers: h, body: JSON.stringify(body) }));
  };
  return { env, apps, rows, send, path, replies, expires };
}

it('signs the app in with an account marked as not deployed, once, and gives it no delegation', async () => {
  const f = await fixture();
  expect((await f.send('prepare', { request: f.path() })).status).toBe(200);
  const res = await f.send('approve', { request: f.path(), nonce: ref, signature: '0x1234' });
  expect(res.status).toBe(200);
  const back = new URL((await res.json() as { redirect: string }).redirect);
  expect(back.origin + back.pathname).toBe(redirect);
  expect(Object.fromEntries(back.searchParams)).toMatchObject({ state: 's'.repeat(22), ac_iss: iss, ac_relay: '1' });
  const exchange = (code_verifier: string) => token({ env: f.env, request: new Request(iss + '/token', { method: 'POST', headers: { origin: new URL(redirect).origin },
    body: JSON.stringify({ grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier, client_id: client.client_id, redirect_uri: redirect }) }) });
  const out = await (await exchange(verifier)).json() as Record<string, unknown>;
  expect(out).toMatchObject({ reservedAccess: { ref, owner: agent, client_id: client.client_id, expires: f.expires } });
  expect(out).not.toHaveProperty('delegation');
  const claims = JSON.parse(Buffer.from(String(out.id_token).split('.')[1]!, 'base64url').toString());
  expect(claims).toMatchObject({ iss, aud: client.client_id, nonce: 'n'.repeat(22), account_state: 'reserved', canonical_agent_id: `eip155:${CHAIN_ID}:${agent}` });
  expect(claims.exp).toBeLessThanOrEqual(f.expires);
  expect((await exchange(verifier)).status).toBe(400); // one use
  // The Home's own routes refuse it, including the two this app may otherwise call.
  await getServer(f.env);
  for (const route of ['friend-invite', 'findable'] as const)
    expect(await personFromBearer(new Request(iss + '/', { headers: { host, authorization: 'Bearer ' + out.id_token } }), f.env, { apps: 'listed', route })).toBeNull();
});

it('signs a person back in to an app they already allowed, and refuses when the gate finds no permission', async () => {
  const f = await fixture(), res = await f.send('continue', { request: f.path() });
  expect(res.status).toBe(200);
  expect(new URL((await res.json() as { redirect: string }).redirect).searchParams.get('code')).toBeTruthy();
  expect((await f.send('continue', { request: f.path({ redirect_uri: 'https://other.example/' }) })).status).toBe(403);
  f.replies.continue = null;
  expect((await f.send('continue', { request: f.path() })).status).toBe(403);
});

it('refuses a request its registration does not allow, before the gate is asked', async () => {
  const f = await fixture();
  for (const over of [{ redirect_uri: 'https://evil.example/' }, { client_id: 'bible-explorer' }, { client_id: 'unknown-app' }, { delegation_template: 'site-login' },
    { delegation_template: 'act-as-me' }, { scope: 'openid everything' }, { delegate: agent }, { code_challenge_method: 'plain' }, { extra: '1' }] as Record<string, string>[])
    expect((await f.send('prepare', { request: f.path(over) })).status).toBe(403);
  expect(f.apps).not.toHaveBeenCalled();
});

it('takes only the person’s own private session on this Home, and never one named in the body', async () => {
  const f = await fixture(), body = { request: f.path() };
  expect((await f.send('prepare', body, {}, ['cookie'])).status).toBe(403);
  expect((await f.send('prepare', body, {}, ['x-home-private'])).status).toBe(403);
  expect((await f.send('prepare', body, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  expect((await f.send('prepare', body, { 'x-home-agent': '0x' + 'cd'.repeat(20) })).status).toBe(403);
  expect((await f.send('prepare', { ...body, agent })).status).toBe(403);
  expect((await f.send('list', { session })).status).toBe(403);
  expect(f.apps).not.toHaveBeenCalled();
  expect((await f.send('withdraw', { client_id: client.client_id })).status).toBe(200);
  expect((await f.send('list', {})).status).toBe(200);
});

it('hands out nothing when the gate names another key, person or app, or refuses', async () => {
  const f = await fixture(), good = f.replies.approve as object;
  for (const bad of [{ ...good, app: agent }, { ...good, owner: key }, { ...good, client_id: 'another-app' }, null]) {
    f.replies.approve = bad;
    expect((await f.send('approve', { request: f.path(), nonce: ref })).status).toBe(403);
  }
  expect(f.rows.size).toBe(0);
});
