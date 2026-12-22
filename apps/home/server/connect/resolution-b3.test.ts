// REVIEW2 HOME-integration B3: `/connect/resolution` forwarded `revoke {grantId}` with the operator's ISSUE_TOKEN for ANY
// signed-in session, login-grade included, and the resolution Worker (ap-demos `demo-resolver`) checks only that token
// on revoke — so anyone signed in could withdraw anyone's private-resolution grant by id. The Home now revokes only when
// the session may act for the grant's ISSUER (the runtime's `mayActFor`, custody grade), the issuer read from the record
// it kept when it forwarded the issue; publish and issue are held to the same rule. Real keys, the real route; the
// runtime's predicate and the resolver Workers are stubbed at the network.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { resolveOrigin } from '../_lib/origin';
import { getServer } from '../_lib/server-broker';
import { onRequestPost } from './resolution';

const BASE = 'https://home.test';
const ALICE = '0x1111111111111111111111111111111111111111';
const ALICE_ORG = '0x2222222222222222222222222222222222222222'; // an agent Alice may act for (custody / steward)
const MALLORY = '0x9999999999999999999999999999999999999999';
const RUNTIME = 'https://runtime.test';
const RESOLVER = 'https://resolver.test';
const PUBS = 'https://pubs.test';

// This route fixture has an active passkey only for its signed-in test subjects.
vi.mock('../_lib/session-custody', async (original) => ({
  ...await original<typeof import('../_lib/session-custody')>(),
  currentPasskey: async (_env: unknown, sub: string, digest: string) => digest === '0x' + 'ab'.repeat(32) && ([ALICE, MALLORY].some(a => sub === 'eip155:34348:' + a)),
}));
function makeKV() {
  const m = new Map<string, string>();
  return { m, async get(k: string) { return m.get(k) ?? null; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); } };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let env: any;
let iss: string;
/** Which accounts each session subject may act for, as the runtime's `/session/may-act-for` answers. */
const MAY: Record<string, string[]> = { [ALICE]: [ALICE, ALICE_ORG], [MALLORY]: [MALLORY] };
let forwarded: Array<{ url: string; body: unknown; auth: string | null }>;

const session = async (sa: string, role: 'custody-grade' | 'login-grade' = 'custody-grade') =>
  mintAgentSession({ sub: `eip155:34348:${sa}` as never, principal: { kind: 'passkey', id: '0x' + 'ab'.repeat(32), assurance: 'onchain-confirmed', role }, assurance: 'onchain-confirmed', aud: 'demo-sso', iss, ttlSeconds: 600 }, (await getServer(env)).signer);
const post = async (token: string | undefined, body: unknown) => {
  const r = await onRequestPost({ request: new Request(`${BASE}/connect/resolution`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env } as never);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const grant = (issuer: string, grantId: string) => ({ specVersion: 'ap.private-resolution-grant/1', grantId, issuer: `eip155:34348:${issuer}`, targetAgent: `eip155:34348:${issuer}`, subject: `eip155:34348:${MALLORY}`, constraints: { expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, proof: { signature: '0x01' } });

beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  env = {
    AUTH_CODES: makeKV(), BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)), BROKER_KID: 'k', DEMO_SSO_AUD: 'demo-sso',
    A2A_CUSTODY_URL: RUNTIME, PUBLICATIONS_URL: PUBS, RESOLVER_URL: RESOLVER, PUBLISH_TOKEN: 'pub-op', ISSUE_TOKEN: 'issue-op',
  };
  iss = resolveOrigin(new Request(BASE), env);
});
beforeEach(() => {
  forwarded = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url === `${RUNTIME}/auth/csrf`) return new Response(JSON.stringify({ token: 'csrf' }), { headers: { 'set-cookie': 'csrf=1; Path=/' } });
    if (url === `${RUNTIME}/session/may-act-for`) {
      // The runtime's predicate, keyed on the session's subject; login-grade answers no.
      const b = JSON.parse(String(init?.body)) as { session: string; account: string };
      const claims = JSON.parse(atob(b.session.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { sub: string; principal: { role: string } };
      const sa = claims.sub.split(':').pop()!.toLowerCase();
      const may = claims.principal.role === 'custody-grade' && (MAY[sa] ?? []).includes(b.account);
      return new Response(JSON.stringify({ ok: true, may }));
    }
    if (url.startsWith(RESOLVER) || url.startsWith(PUBS)) {
      forwarded.push({ url, body: JSON.parse(String(init?.body ?? '{}')), auth: headers.get('authorization') });
      return new Response(JSON.stringify({ ok: true }), { status: url.endsWith('/grants') ? 201 : 200 });
    }
    return new Response('{}', { status: 404 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('the Home spends the resolver\'s operator token only for an agent the session may act for (REVIEW2 HOME-integration B3)', () => {
  it('revoke: a stranger — or a login-grade session — cannot withdraw another person\'s grant by its id; its issuer can', async () => {
    expect((await post(await session(ALICE), { action: 'issue', grant: grant(ALICE_ORG, 'apd1_alices-grant') })).status).toBe(201);
    forwarded = [];
    const stranger = await post(await session(MALLORY), { action: 'revoke', grantId: 'apd1_alices-grant' });
    expect(stranger.status).toBe(403);
    const loginGrade = await post(await session(ALICE, 'login-grade'), { action: 'revoke', grantId: 'apd1_alices-grant' });
    expect(loginGrade.status).toBe(403);
    expect(forwarded).toEqual([]);
    const own = await post(await session(ALICE), { action: 'revoke', grantId: 'apd1_alices-grant' });
    expect(own.status).toBe(200);
    expect(forwarded).toEqual([{ url: `${RESOLVER}/v1/private/grants/revoke`, body: { grantId: 'apd1_alices-grant' }, auth: 'Bearer issue-op' }]);
  });
  it('revoke: a grant this Home has no record of issuing is refused, whatever the request says', async () => {
    const r = await post(await session(ALICE), { action: 'revoke', grantId: 'apd1_never-issued-here', issuer: ALICE });
    expect(r.status).toBe(404);
    expect(forwarded).toEqual([]);
  });
  it('the Home keeps the issuer under the id\'s digest, never the id itself', async () => {
    await post(await session(ALICE), { action: 'issue', grant: grant(ALICE, 'apd1_the-capability') });
    const keys = [...env.AUTH_CODES.m.keys()].filter((k: string) => k.startsWith('resolution-grant:'));
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k).not.toContain('apd1_');
  });
  it('issue: only for an issuer the session may act for', async () => {
    const r = await post(await session(MALLORY), { action: 'issue', grant: grant(ALICE, 'apd1_forged-for-alice') });
    expect(r.status).toBe(403);
    expect(forwarded).toEqual([]);
  });
  it('publish: only for the publication\'s agent the session may act for', async () => {
    const pub = { specVersion: 'x', publicationId: 'p1', channelId: 'c', agentId: `eip155:34348:${ALICE}` };
    expect((await post(await session(MALLORY), { action: 'publish', publication: pub })).status).toBe(403);
    expect(forwarded).toEqual([]);
    expect((await post(await session(ALICE), { action: 'publish', publication: pub })).status).toBe(200);
    expect(forwarded.map((f) => f.url)).toEqual([`${PUBS}/v1/publications`]);
  });
});
