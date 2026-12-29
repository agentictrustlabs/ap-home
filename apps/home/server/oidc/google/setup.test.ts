// A private Google account's deployment by its person's choice: approve, confirm with Google, finish. Only Google, the
// estate's resolver and the private account service are stand-ins.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { FnContext } from '../../_lib/server-broker';
import { toCanonicalAgentId } from '@agenticprimitives/identity-directory-adapters';

vi.mock('../../../src/lib/chain', async (orig) => ({ ...await orig<typeof import('../../../src/lib/chain')>(), CHAIN_ID: 3432073 }));
vi.mock('@agenticprimitives/connect-auth/google', async (orig) => ({ ...await orig<typeof import('@agenticprimitives/connect-auth/google')>(), completeLogin: vi.fn() }));
vi.mock('../../_lib/kms-resolve', () => ({ resolveKmsAgent: vi.fn() }));
vi.mock('@agenticprimitives/connect', { spy: true });
import { completeLogin } from '@agenticprimitives/connect-auth/google';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { resolveKmsAgent } from '../../_lib/kms-resolve';
import { onRequestGet as callback } from './callback';
import { googleSetup } from './setup';
import { readOidcFacet } from '../../../src/lib/kv-indexer';

const origin = 'https://ap1.agenticprimitives.net', issuer = 'https://accounts.google.com', chainId = 3432073;
const agent = '0x1111111111111111111111111111111111111111', other = '0x2222222222222222222222222222222222222222';
const agentId = toCanonicalAgentId(chainId, agent);
const session = '0x' + 'b'.repeat(64), proof = '0x' + 'c'.repeat(64);
const provider = { iss: issuer, sub: '12345678900', email: 'fixture@example.test', emailVerified: true, name: null };
const facet = 'facet:oidc:' + issuer + '#' + provider.sub;
const rows = new Map<string, string>();
const kv = {
  get: async (k: string) => rows.get(k) ?? null, put: async (k: string, v: string) => { rows.set(k, v); },
  delete: async (k: string) => { rows.delete(k); },
  take: async (k: string) => { const v = rows.get(k); rows.delete(k); return v ?? null; },
};
const expires = () => Math.floor(Date.now() / 1000) + 800;
const gate = { state: vi.fn(), open: vi.fn(), act: vi.fn() };
const env = {
  GOOGLE_CLIENT_ID: 'fixture', GOOGLE_CLIENT_SECRET: 'fixture', GOOGLE_REDIRECT_URI: origin + '/oidc/google/callback',
  AUTH_CODES: kv, ALLOWED_ISSUER_HOSTS: new URL(origin).host, PRIVATE_AGENT_GATE: gate,
} as unknown as FnContext['env'];
const post = (action: string, over: { cookie?: string; headers?: Record<string, string> } = {}) => googleSetup({ env, request: new Request(origin + '/connect/google-setup', {
  method: 'POST', body: JSON.stringify({ action }), headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
    'x-home-private': 'reserved-v1', 'x-home-setup': 'deploy-v1', 'x-home-agent': agent, cookie: `__Host-ap-private=${agent}.${session}` + (over.cookie ? '; ' + over.cookie : ''), ...over.headers },
}) });
const cookieOf = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!;

async function confirmed(over: Record<string, string> = {}) {
  const started = await post('start');
  expect(started.status).toBe(200);
  const state = new URL(((await started.json()) as { url: string }).url).searchParams.get('state')!;
  return callback({ env, request: new Request(`${origin}/oidc/google/callback?state=${state}&code=fixture`, { headers: {
    'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', cookie: cookieOf(started), ...over } }) });
}
beforeAll(async () => {
  const pair = await generateBrokerKeypair('ES256');
  env.BROKER_PRIVATE_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
});
beforeEach(() => {
  rows.clear(); vi.clearAllMocks();
  vi.mocked(completeLogin).mockResolvedValue({ ok: true, principal: provider } as Awaited<ReturnType<typeof completeLogin>>);
  vi.mocked(resolveKmsAgent).mockResolvedValue({ ok: true, agentId });
  gate.state.mockResolvedValue('reserved');
  gate.open.mockImplementation(async () => ({ session: proof, agent, method: 'google', expires: expires() }));
  gate.act.mockImplementation(async ({ command }: { command: { action: string } }) => command.action === 'logout' ? { action: 'logout' }
    : { action: 'summary', agent, method: 'google', chainId, expires: expires(), grants: [] });
});

it('issues the custody session only after approval, Google and the same private session, and only once', async () => {
  const back = await confirmed();
  expect(back.status).toBe(200);
  const cookie = cookieOf(back);
  expect(back.headers.get('set-cookie')).toMatch(/^__Host-ap-google-setup=0x[a-f0-9]{64}; Max-Age=300; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  expect(await back.text()).not.toContain(provider.sub);
  expect(mintAgentSession).not.toHaveBeenCalled();
  expect(rows.has(facet)).toBe(false);
  const done = await post('finish', { cookie });
  expect(await done.json()).toMatchObject({ status: 'issued', via: 'google', custody: true, agent, setup: true });
  expect(gate.open).toHaveBeenCalledTimes(1);
  expect(vi.mocked(mintAgentSession).mock.calls[0]![0]).toMatchObject({ sub: agentId, rotation: 0, principal: { kind: 'oidc', id: issuer + '#' + provider.sub } });
  expect(rows.has(facet)).toBe(true);
  expect((await post('finish', { cookie })).status).toBe(403);
});

it('makes the new home the one this Google account opens, when an older sign-in recorded an address nobody used', async () => {
  rows.set(facet, JSON.stringify([{ agent: toCanonicalAgentId(chainId, other), ref: 'kv-oidc', assurance: 'asserted' }]));
  gate.state.mockImplementation(async (q: { agent: string }) => q.agent === agent ? 'reserved' : 'absent');
  const back = await confirmed();
  expect((await post('finish', { cookie: cookieOf(back) })).status).toBe(200);
  expect(await readOidcFacet(kv, issuer, provider.sub)).toBe(agentId);
});

it.each([
  ['another Google account', () => vi.mocked(resolveKmsAgent).mockResolvedValue({ ok: true, agentId: toCanonicalAgentId(chainId, other) })],
  ['an account deployed meanwhile', () => gate.state.mockResolvedValue('deployed')],
  ['another private session', () => gate.act.mockImplementation(async () => ({ action: 'summary', agent: other, method: 'google', chainId, expires: expires(), grants: [] }))],
  ['a refused proof', () => gate.open.mockRejectedValue(Error('no'))],
])('refuses to finish for %s', async (_name, change) => {
  const started = post('start'); await started; // the approval itself is valid
  const changesAnswer = _name === 'another Google account';
  if (changesAnswer) change();
  const back = await confirmed();
  if (!changesAnswer) change();
  const res = back.status === 200 ? await post('finish', { cookie: cookieOf(back) }) : back;
  expect(res.status).toBe(403);
  expect(mintAgentSession).not.toHaveBeenCalled();
  expect(rows.has(facet)).toBe(false);
});

it('refuses another browser, a missing approval and a request from another site', async () => {
  expect((await confirmed({ cookie: '__Host-ap-google=0x' + 'd'.repeat(64) })).status).toBe(403);
  expect((await post('finish')).status).toBe(403);
  for (const headers of <Record<string, string>[]>[{ 'x-home-setup': '' }, { 'x-home-agent': other }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }])
    expect((await post('start', { headers })).status).toBe(403);
  expect(mintAgentSession).not.toHaveBeenCalled();
});
