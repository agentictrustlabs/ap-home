import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';
import type { FnContext } from '../../_lib/server-broker';

vi.mock('../../../src/lib/domain', async (orig) => ({ ...await orig<typeof import('../../../src/lib/domain')>(), CONNECT_DOMAIN: 'faithnet.me' }));
vi.mock('@agenticprimitives/connect-auth/google', async (orig) => ({ ...await orig<typeof import('@agenticprimitives/connect-auth/google')>(), completeLogin: vi.fn() }));
vi.mock('../../_lib/kms-resolve', () => ({ resolveKmsAgent: vi.fn() }));
vi.mock('@agenticprimitives/connect', { spy: true });
import { completeLogin } from '@agenticprimitives/connect-auth/google';
import { getServer } from '../../_lib/server-broker';
import { onRequestPost as verifyEmail } from '../../connect/email-verify';
import { generateBrokerKeypair, importJwks, mintAgentSession, verifyAgentSession } from '@agenticprimitives/connect';
import { resolveKmsAgent } from '../../_lib/kms-resolve';
import { emailHash, recordOidcFacet } from '../../../src/lib/kv-indexer';
import { googleSubjectHint } from '../../../src/lib/partner-review';
import { onRequestPost } from './start';
import { onRequestGet as callback } from './callback';

const origin = 'https://www.faithnet.me';
const sub = toCanonicalAgentId(34348, '0x1111111111111111111111111111111111111111');
const member = sub.split(':')[2]!;
const provider = { iss: 'https://accounts.google.com', sub: '123456', email: null, emailVerified: true, name: null };
const query = new URLSearchParams({
  client_id: 'saltexchange', redirect_uri: 'https://saltexchange.faithnet.town/',
  response_type: 'code', scope: 'openid agent', state: 'salt-attempt', code_challenge: 'c'.repeat(43),
  code_challenge_method: 'S256', delegate: '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0',
  delegation_template: 'org-create', org_base: 'Test organization', org_purpose: 'saltexchange:funded-organization', member, prompt: 'consent',
});
const search = '?' + query;
const rows = new Map<string, string>();
const kv = {
  get: async (k: string) => rows.get(k) ?? null,
  put: async (k: string, v: string) => { rows.set(k, v); },
  delete: async (k: string) => { rows.delete(k); },
  take: async (k: string) => {
    const value = rows.get(k);
    rows.delete(k);
    return value ?? null;
  },
};
const env = {
  GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test',
  GOOGLE_REDIRECT_URI: origin + '/oidc/google/callback', AUTH_CODES: kv,
} as unknown as FnContext['env'];
const start = (q = search, from = origin) => onRequestPost({ env, request: new Request(origin + '/oidc/google/start', {
  method: 'POST', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify({ search: q, hint: provider.sub }),
}) });

async function attempt() {
  const response = await start();
  expect(response.status).toBe(200);
  const providerUrl = new URL((await response.json()).url);
  expect(providerUrl.searchParams.get('prompt')).toBe('none');
  expect(providerUrl.searchParams.get('login_hint')).toBe(provider.sub);
  const dest = new URL(env.GOOGLE_REDIRECT_URI!);
  dest.searchParams.set('state', providerUrl.searchParams.get('state')!);
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  return (params: Record<string, string>, headers = { cookie }) => {
    for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
    return callback({ env, request: new Request(dest, { headers }) });
  };
}
beforeAll(async () => {
  const key = await generateBrokerKeypair('ES256');
  env.BROKER_PRIVATE_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', key.privateKey));
  env.BROKER_KID = 'test';
});

async function checkWeek(token: string) {
  const { jwks } = await getServer(env);
  const result = await verifyAgentSession(token, {
    keys: await importJwks(jwks), expectedIss: origin, expectedAud: 'demo-sso',
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.session.sub).toBe(sub);
  expect(result.session.exp - result.session.iat).toBe(7 * 24 * 3600);
}

beforeEach(async () => {
  rows.clear();
  vi.clearAllMocks();
  vi.mocked(completeLogin).mockResolvedValue({ ok: true, principal: provider } as Awaited<ReturnType<typeof completeLogin>>);
  vi.mocked(resolveKmsAgent).mockResolvedValue({ ok: true, agentId: sub });
  await recordOidcFacet(kv, provider.iss, provider.sub, sub);
});

it('offers a quiet provider check only for the registered organization review from Home', async () => {
  expect((await start(search, 'https://saltexchange.faithnet.town')).status).toBe(403);
  const invalid = [
    search.replace('prompt=consent', 'prompt=login'),
    search + '&return_to=elsewhere',
    search.replace('saltexchange.faithnet.town', 'another.example'),
  ];
  for (const request of invalid) expect((await start(request)).status).toBe(400);
  const saved = (id: string) => 'test.' + btoa(JSON.stringify({ sub, principal: { kind: 'oidc', id } })) + '.test';
  expect(googleSubjectHint(saved(provider.iss + '#' + provider.sub), member)).toBe(provider.sub);
  expect(googleSubjectHint(saved('email#fixture'), member)).toBeNull();
  expect(googleSubjectHint(saved(provider.iss + '#' + provider.sub), 'another person')).toBeUndefined();
});

it('returns to the same review on an interaction requirement without minting a session', async () => {
  const finish = await attempt();
  const res = await finish({ error: 'interaction_required' });
  expect(res.headers.get('location')).toBe(origin + '/' + search);
  expect(completeLogin).not.toHaveBeenCalled();
  expect(mintAgentSession).not.toHaveBeenCalled();
  expect((await finish({ error: 'interaction_required' })).status).toBe(400);
});

it('checks the initiating browser and the linked and derived account before issuing a session', async () => {
  let finish = await attempt();
  expect((await finish({ code: 'sample' }, { cookie: '' })).status).toBe(403);
  vi.mocked(resolveKmsAgent).mockResolvedValue({
    ok: true, agentId: toCanonicalAgentId(34348, '0x2222222222222222222222222222222222222222'),
  });
  expect((await finish({ code: 'sample' })).headers.get('location')).toBe(origin + '/' + search);
  expect(mintAgentSession).not.toHaveBeenCalled();
  rows.clear();
  finish = await attempt();
  vi.mocked(resolveKmsAgent).mockClear();
  expect((await finish({ code: 'sample' })).headers.get('location')).toBe(origin + '/' + search);
  expect(resolveKmsAgent).not.toHaveBeenCalled();
  expect(mintAgentSession).not.toHaveBeenCalled();
});

it('issues a seven-day FaithNet Home sign-in only after Google proves the requested custodian', async () => {
  const finish = await attempt();
  const response = await finish({ code: 'sample' });
  expect(mintAgentSession).toHaveBeenCalledWith(expect.objectContaining({ sub, aud: 'demo-sso', ttlSeconds: 604800 }), expect.anything());
  expect(response.headers.get('location')).toMatch(/^https:\/\/www\.faithnet\.me\/\?code=/);
  expect(response.headers.get('set-cookie')).toContain('Max-Age=604800');
  const code = new URL(response.headers.get('location')!).searchParams.get('code');
  await checkWeek(JSON.parse(rows.get('code:' + code)!).token);
});

it('issues the same seven-day session for email and consumes the verification code', async () => {
  const email = 'member@example.org';
  const otp = '123456';
  const key = 'emailotp:' + await emailHash(email);
  rows.set(key, JSON.stringify({ code: otp, aud: 'demo-sso', attempts: 0 }));
  const verify = () => verifyEmail({ env, request: new Request(origin + '/connect/email/verify', {
    method: 'POST', body: JSON.stringify({ email, otp }),
  }) });
  const response = await verify();
  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toContain('Max-Age=604800');
  await checkWeek((await response.json()).token);
  expect((await verify()).status).toBe(400);
});
