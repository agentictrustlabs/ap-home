// All exchanges are local. Keep the real Google PKCE start, broker routes,
// browser cookie checks, and ordinary session mint. Substitute only Google,
// the estate's authenticated resolver and the internal private account service.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { PrivateAgentGate } from '@ap-home/shared/private-agent';
import type { FnContext } from '../../_lib/server-broker';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import { sha256, stringToHex, type Hex } from 'viem';

vi.mock('../../../src/lib/chain', async (orig) => ({ ...await orig<typeof import('../../../src/lib/chain')>(), CHAIN_ID: 3432073 }));
vi.mock('@agenticprimitives/connect-auth/google', async (orig) => ({ ...await orig<typeof import('@agenticprimitives/connect-auth/google')>(), completeLogin: vi.fn() }));
vi.mock('../../_lib/retired-facet', () => ({ retiredFacet: vi.fn() }));
vi.mock('../../_lib/kms-resolve', () => ({ resolveKmsAgent: vi.fn() }));
vi.mock('@agenticprimitives/connect', { spy: true });
import { completeLogin } from '@agenticprimitives/connect-auth/google';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { resolveKmsAgent } from '../../_lib/kms-resolve';
import { retiredFacet } from '../../_lib/retired-facet';
import { openPrivateAgent } from '../../_lib/private-agent';
import { onRequestGet as start } from './start';
import { personalGoogleConfigured } from './personal';
import { onRequestPost as rotate } from './rotate';
import { onRequestGet as callback } from './callback';

const origin = 'https://ap1.agenticprimitives.net';
const callbackUrl = origin + '/oidc/google/callback';
const aud = 'demo-sso', chainId = 3432073;
const agent = '0x1111111111111111111111111111111111111111';
const agentId = toCanonicalAgentId(chainId, agent);
const issuer = 'https://accounts.google.com';
const provider = { iss: issuer, sub: '12345678900', email: 'fixture@example.test', emailVerified: true, name: null };
const key = issuer + '#' + provider.sub;
const session = ('0x' + 'b'.repeat(64)) as Hex;
const state = vi.fn<PrivateAgentGate['state']>();
const open = vi.fn<PrivateAgentGate['open']>();
const rows = new Map<string, string>();
const kv = {
  get: async (k: string) => rows.get(k) ?? null,
  put: async (k: string, v: string) => { rows.set(k, v); },
  delete: async (k: string) => { rows.delete(k); },
  take: async (k: string) => {
    const v = rows.get(k);
    rows.delete(k);
    return v ?? null;
  },
};
const env = {
  GOOGLE_CLIENT_ID: 'fixture', GOOGLE_CLIENT_SECRET: 'fixture', GOOGLE_REDIRECT_URI: callbackUrl,
  AUTH_CODES: kv, ALLOWED_ISSUER_HOSTS: new URL(origin).host + ',*.ap1.agenticprimitives.net',
  PRIVATE_AGENT_GATE: { state, open },
} as unknown as FnContext['env'];
const headers = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1' };
const query = 'aud=demo-sso&redirect_uri=' + encodeURIComponent(origin + '/');
const direct = query + '&home=personal-v1';
const begin = (search = direct, overrides = {}, context = env) => start({
  env: context, request: new Request(origin + '/oidc/google/start?' + search, { headers: { ...headers, ...overrides } }),
});

async function attempt(search = direct) {
  const response = await begin(search);
  expect(response.status).toBe(302);
  const url = new URL(response.headers.get('location')!);
  const id = url.searchParams.get('state')!;
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('prompt')).toBe('select_account');
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const target = callbackUrl + '?state=' + id + '&code=fixture&iss=' + encodeURIComponent(issuer);
  const finish = (overrides = {}, url = target, credentials = env) => callback({
    env: credentials, request: new Request(url, { headers: { ...headers, 'sec-fetch-site': 'cross-site', cookie, ...overrides } }),
  });
  return { id, cookie, finish, target, stashKey: 'oidc:' + id };
}
const opened = () => ({ session, agent, method: 'google', expires: Math.floor(Date.now() / 1000) + 840 } as const);
const verified = (principal = provider) => vi.mocked(completeLogin)
  .mockResolvedValue({ ok: true, principal } as Awaited<ReturnType<typeof completeLogin>>);
const noWrites = () => {
  expect(mintAgentSession).not.toHaveBeenCalled();
  expect([...rows.keys()].filter(k => !k.startsWith('oidc:'))).toEqual([]);
};
beforeAll(async () => {
  const pair = await generateBrokerKeypair('ES256');
  env.BROKER_PRIVATE_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
});
beforeEach(() => {
  rows.clear();
  vi.clearAllMocks();
  verified();
  vi.mocked(resolveKmsAgent).mockResolvedValue({ ok: true, agentId });
  state.mockResolvedValue('absent');
  open.mockImplementation(async () => opened());
});

it.each(['absent', 'reserved'] as const)('opens the %s Google account only once, with no email, code, link or recognition', async status => {
  state.mockResolvedValue(status);
  const { id, cookie, finish } = await attempt();
  expect(cookie).toMatch(/^__Host-ap-google=0x[0-9a-f]{64}$/);
  const [a, b] = await Promise.all([finish(), finish()]);
  expect([a.status, b.status].sort()).toEqual([200, 400]);
  const res = a.ok ? a : b;
  expect(res.headers.get('set-cookie')).toMatch(/^__Host-ap-private=.*; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.has('location')).toBe(false);
  const html = await res.text();
  expect(html).toContain('content="0;url=/"');
  for (const hidden of [provider.email, provider.sub, agent, id, 'fixture', session]) expect(html).not.toContain(hidden);
  expect(completeLogin).toHaveBeenCalledTimes(1);
  expect(resolveKmsAgent).toHaveBeenCalledWith(env, issuer, provider.sub, 0);
  expect(state).toHaveBeenCalledWith({ iss: origin, chainId, agent });
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith({ iss: origin, aud, chainId, agent, proof: {
    kind: 'google', iss: issuer, sub: provider.sub, rotation: 0, nonce: sha256(stringToHex('ap-google-login-v1:' + id)),
  } });
  expect(rows.size).toBe(0);
  noWrites();
});

it('allows only the exact foreground Home start with a trusted callback and atomic storage', async () => {
  for (const search of [direct + '&home=personal-v1', direct + '&link_token=sample', direct + '&member=any',
    direct + '&aud=demo-sso', direct.replace('demo-sso','other'), direct.replace('personal-v1','other'),
    direct.replace('ap1.', 'alias.ap1.'), direct.replace('ap1.', 'elsewhere.'), direct.replace('&home=', 'another&home=')]) {
    expect((await begin(search)).status).toBe(403);
  }
  for (const altered of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-user': '' }, { 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-dest': 'iframe' }, { authorization: 'Bearer example' }, { host: 'alias.ap1.agenticprimitives.net' }]) {
    expect((await begin(direct, altered)).status).toBe(403);
  }
  for (const altered of [{ PRIVATE_AGENT_GATE: undefined }, { AUTH_CODES: { ...kv, take: undefined } },
    { GOOGLE_REDIRECT_URI: origin + '/other' }, { DEMO_SSO_AUD: 'different' }]) {
    expect((await begin(direct, {}, { ...env, ...altered } as FnContext['env'])).status).toBe(403);
  }
  expect(rows.size).toBe(0);
});

it('refuses browser substitution, duplicate parameters and flow changes before taking state or contacting Google', async () => {
  const { finish, cookie, target, stashKey } = await attempt();
  const another = await attempt();
  for (const override of [{ cookie: '' }, { cookie: another.cookie }, { cookie: cookie + '; ' + cookie },
    { 'sec-fetch-dest': 'iframe' }, { host: 'alias.ap1.agenticprimitives.net' }]) {
    expect((await finish(override)).status).toBe(403);
  }
  for (const part of ['&state=x', '&code=x', '&redirect_uri=/', '&home=personal-v1', '&link_token=x']) {
    expect((await finish({}, target + part)).status).toBe(403);
  }
  const original = rows.get(stashKey)!;
  for (const changed of [{ purpose: 'connector' }, { reviewSearch: '?state=foo' }, { linkToken: 'test' },
    { aud: 'other' }, { rpRedirect: 'https://other.test' }, { expires: 0 }, { client: 'other' }]) {
    rows.set(stashKey, JSON.stringify({ ...JSON.parse(original), ...changed }));
    expect((await finish()).status).toBe(403);
  }
  expect(completeLogin).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  noWrites();
});

it('rejects missing or unverified identity, conflicting custody, wrong chain and absent KMS without falling back', async () => {
  for (const changed of [{ emailVerified: false }, { sub: 'another#subject' }, { sub: '' }, { iss: 'accounts.google.com' }]) {
    verified({ ...provider, ...changed });
    expect((await (await attempt()).finish()).status).toBe(403);
  }
  expect(resolveKmsAgent).not.toHaveBeenCalled();
  verified();
  for (const [name, value] of [['rotation:', '1'], ['rotation:', 'bad'], ['facet:oidc:', '{'], ['facet:oidc:', '[]'],
    ['facet:oidc:', JSON.stringify([{ agent: 'someone', ref: 'kv-oidc', assurance: 'asserted' }])],
    ['facet:oidc:', JSON.stringify([{ agent: agentId, ref: 'other', assurance: 'asserted' }])]] as const) {
    rows.set(name + key, value);
    expect((await (await attempt()).finish()).status).toBe(403);
    rows.delete(name + key);
  }
  vi.mocked(resolveKmsAgent).mockResolvedValue({ok:true, agentId: toCanonicalAgentId(1,agent)});
  expect((await (await attempt()).finish()).status).toBe(403);
  vi.mocked(resolveKmsAgent).mockResolvedValue({ok:false,reason:'unavailable'});
  expect((await (await attempt()).finish()).status).toBe(403);
  expect(open).not.toHaveBeenCalled();
  noWrites();
});

const older = agentId.replace('111', '222');
const linkedTo = (...agents: string[]) => rows.set('facet:oidc:' + key, JSON.stringify(agents.map(a => ({ agent: a, ref: 'kv-oidc', assurance: 'asserted' }))));
const accountStates = (old: 'absent' | 'reserved' | 'deployed') =>
  state.mockImplementation(async q => agentId.endsWith(q.agent) ? 'absent' : old);

it.each([
  ['an address nobody ever used', 'absent', false, older],
  ['a home on the replaced contracts', 'deployed', true, older],
  ['an account on a chain this Home no longer serves', 'reserved', false, toCanonicalAgentId(84532, agent)],
] as const)('opens the current account when an older sign-in recorded %s', async (_name, status, retired, link) => {
  linkedTo(link);
  accountStates(status);
  vi.mocked(retiredFacet).mockResolvedValue(retired);
  const response = await (await attempt()).finish();
  expect(response.status).toBe(200);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ agent }));
  expect(mintAgentSession).not.toHaveBeenCalled();
});

it.each([
  ['a live home', 'deployed', false], ['a home the chain could not answer for', 'deployed', 'unreadable'],
  ['another private account', 'reserved', false],
] as const)('still refuses a Google account linked to %s, even after an unusable one', async (_name, status, retired) => {
  linkedTo(toCanonicalAgentId(84532, agent), older);
  accountStates(status);
  vi.mocked(retiredFacet).mockResolvedValue(retired);
  expect((await (await attempt()).finish()).status).toBe(403);
  expect(open).not.toHaveBeenCalled();
});

it('cannot enroll a private user through the existing unmarked Google flow or the ordinary POST broker', async () => {
  for (const status of ['absent','reserved','unavailable'] as const) {
    state.mockResolvedValue(status);
    expect((await (await attempt(query)).finish()).status).toBe(403);
  }
  const request = new Request(origin + '/connect/private-agent', {
    method:'POST', headers:{origin,'content-type':'application/json','x-home-private':'reserved-v1'},
  });
  expect((await openPrivateAgent({request, env}, { iss: origin, aud, agent, chainId,
    proof: { kind:'google', iss:'https://accounts.google.com', sub:provider.sub, rotation:0, nonce:session },
  })).status).toBe(403);
  expect(open).not.toHaveBeenCalled();
  noWrites();
});

it('treats unavailable, stale or mismatched service replies as final', async () => {
  state.mockResolvedValueOnce('unavailable').mockRejectedValueOnce(Error('unavailable'));
  expect((await (await attempt()).finish()).status).toBe(403);
  expect((await (await attempt()).finish()).status).toBe(403);
  expect(open).not.toHaveBeenCalled();
  for (const reply of [null, {...opened(),method:'email' as const}, {...opened(),expires:1}, {...opened(),agent:'0x2222222222222222222222222222222222222222' as const}]) {
    open.mockResolvedValueOnce(reply);
    const result = await (await attempt()).finish();
    expect(result.status).toBe(403);
    expect(result.headers.has('set-cookie')).toBe(false);
  }
  noWrites();
});

it.each([query,direct])('retains the ordinary deployed account session for %s', async search => {
  state.mockResolvedValue('deployed');
  const response = await (await attempt(search)).finish();
  expect(response.headers.get('location')).toMatch(/^https:\/\/ap1\.agenticprimitives\.net\/\?code=/);
  expect(response.headers.get('set-cookie')).not.toContain('__Host-ap-private');
  expect(mintAgentSession).toHaveBeenCalledWith(expect.objectContaining({sub:agentId, aud, rotation:0}), expect.anything());
  expect(open).not.toHaveBeenCalled();
});

it('reports readiness only for the fully configured Home on the exact AP1 origin', () => {
  const request = new Request(origin + '/connect/private-agent');
  expect(personalGoogleConfigured({request, env})).toBe(true);
  for (const field of ['GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','GOOGLE_REDIRECT_URI','PRIVATE_AGENT_GATE']) {
    expect(personalGoogleConfigured({ request, env: { ...env, [field]: undefined } })).toBe(false);
  }
  expect(personalGoogleConfigured({request, env: {...env, GOOGLE_REDIRECT_URI: origin + '/other'}})).toBe(false);
  const alias = new Request(request.url.replace('ap1.', 'alias.ap1.'));
  expect(personalGoogleConfigured({ request: alias, env })).toBe(false);
});

it('keeps an existing Google custodian at the current rotation when a new rotated account cannot sign in', async () => {
  state.mockResolvedValue('deployed');
  const response = await (await attempt()).finish();
  const code = new URL(response.headers.get('location')!).searchParams.get('code');
  const { token } = JSON.parse(rows.get('code:' + code)!);
  const request = new Request(origin + '/oidc/google/rotate', {
    method: 'POST', headers: { origin, authorization: 'Bearer ' + token },
  });
  const refused = await rotate({ request, env });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({error:'google_rotation_unavailable'});
  expect(rows.has('rotation:' + key)).toBe(false);
});
