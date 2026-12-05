// WHICH HOME ROUTES TAKE AN APP'S OWN id_token AS THE PERSON (ported from global-church/gcid adcc4cb7, with ap-home's
// route list). An app's token is refused on every route its CURATED entry does not list in `home_api_bearer`; a
// member-registered app never qualifies; the person's Home session is accepted everywhere it was. Real keys, real verifiers.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession, mintIdToken } from '@agenticprimitives/connect';
import { resolveOrigin } from './origin';
import { getServer } from './server-broker';
import { appMayBear, personFromBearer } from './person-bearer';
import * as relatedOrgs from '../connect/related-orgs';
import * as sessionToken from '../connect/session-token';
import * as findable from '../connect/findable';
import * as friendInvite from '../connect/friend-invite';
import * as profileProposal from '../connect/profile-proposal';
import * as inbox from '../connect/inbox';
import * as library from '../connect/library';
import * as channels from '../connect/channels';
import * as uupg from '../connect/uupg-alliance-request';

const PERSON = '0x3a7bc77ef3d65f2c520cd56cd76c2e1423f20753';
const ORG = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const BASE = 'https://home.test';

function makeKV() {
  const m = new Map<string, string>();
  return {
    m,
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let env: any;
let iss: string;
const SUB = `eip155:34348:${PERSON}` as Parameters<typeof mintIdToken>[0]['sub'];
const idToken = async (aud: string, nonce?: string) =>
  mintIdToken({ iss, sub: SUB, aud, ttlSeconds: 600, ...(nonce ? { nonce } : {}) }, (await getServer(env)).signer);
const homeSession = async (ttlSeconds = 600) =>
  mintAgentSession({ sub: SUB, principal: { kind: 'email', id: 'h', assurance: 'asserted', role: 'login-grade' }, assurance: 'asserted', aud: 'demo-sso', iss, ttlSeconds }, (await getServer(env)).signer);
const req = (path: string, bearer: string, init: RequestInit = {}) =>
  new Request(`${BASE}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (h: (c: any) => Promise<Response>, r: Request) => h({ request: r, env });

beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  env = {
    AUTH_CODES: makeKV(),
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    BROKER_KID: 'test-broker',
    DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://localhost:0',
  };
  iss = resolveOrigin(new Request(BASE), env);
  // A MEMBER-registered app (any signed-in person can make one).
  env.AUTH_CODES.m.set('oidc-app:member-app', JSON.stringify({ client_id: 'member-app', name: 'Member App', owner: PERSON, redirect_uris: ['https://member.example/'], allowed_scopes: ['openid'], allowed_delegation_templates: ['site-login', 'org-create'], delegate: PERSON, createdAt: '', updatedAt: '' }));
  // One org link of the person's, requested by Gather, with a stewardship wire on it.
  env.AUTH_CODES.m.set(`related-idx:${PERSON}`, JSON.stringify([ORG]));
  env.AUTH_CODES.m.set(`related:${PERSON}:${ORG}`, JSON.stringify({ orgAgent: ORG, orgName: 'host.org', purpose: 'gather:host', requestedBy: 'gather-app', relationship: 'steward', siteDelegation: null, proofHash: null, stewardshipDelegation: { delegator: ORG, delegate: PERSON, signature: '0x03' } }));
});

describe('appMayBear — the curated list, nothing else', () => {
  it('each app bears only on the routes its curated entry lists', () => {
    expect(appMayBear('gather-app', 'related-orgs')).toBe(true);
    expect(appMayBear('gather-app', 'app-invite')).toBe(true);
    expect(appMayBear('gather-app', 'library')).toBe(false);
    expect(appMayBear('skills-app', 'library')).toBe(true);
    expect(appMayBear('family-field', 'session-token')).toBe(true);
    expect(appMayBear('uupg-tracker', 'org-invite')).toBe(true);
    expect(appMayBear('pokernight', 'inbox')).toBe(false);
    expect(appMayBear('demo-web', 'related-orgs')).toBe(false);
    expect(appMayBear('member-app', 'related-orgs')).toBe(false);
    expect(appMayBear(null, 'related-orgs')).toBe(false);
  });
});

describe('personFromBearer — an app token only where the route says so', () => {
  it('a Home session always; an app token only when listed for the route', async () => {
    expect(await personFromBearer(req('/x', await homeSession()), env, { apps: 'listed', route: 'friend-invite' })).toMatchObject({ person: PERSON, via: 'session' });
    expect(await personFromBearer(req('/x', await idToken('family-field', 'n')), env, { apps: 'listed', route: 'friend-invite' })).toMatchObject({ person: PERSON, client: 'family-field' });
    expect(await personFromBearer(req('/x', await idToken('gather-app', 'n')), env, { apps: 'listed', route: 'friend-invite' })).toBeNull();
    expect(await personFromBearer(req('/x', await idToken('member-app')), env, { apps: 'listed', route: 'friend-invite' })).toBeNull();
  });
  it("'any' takes a registered app's token, member-registered included", async () => {
    expect(await personFromBearer(req('/x', await idToken('member-app')), env, { apps: 'any' })).toMatchObject({ person: PERSON, via: 'app', client: 'member-app' });
  });
});

describe('/connect/related-orgs — listed apps keep the person view; others are refused', () => {
  it.each(['home-session', 'relying-app-id-token'])('%s expires and renews at the protected Home resource', async (kind) => {
    const issuedAt = Math.floor(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(issuedAt);
    const sessionLifetime = 12 * 60 * 60;
    async function issue() {
      const session = await homeSession(sessionLifetime);
      if (kind === 'home-session') return { bearer: session, seconds: sessionLifetime };
      const response = await call(sessionToken.onRequestPost, req('/connect/session-token', session, {
        method: 'POST', body: JSON.stringify({ client_id: 'gather-app' }),
      }));
      expect(response.status).toBe(200);
      const grant = await response.json() as { id_token: string; expires_in: number };
      expect(grant.expires_in).toBe(3600);
      return { bearer: grant.id_token, seconds: grant.expires_in };
    }
    const read = (bearer: string) => call(relatedOrgs.onRequestGet, req('/connect/related-orgs', bearer));
    try {
      const original = await issue();
      const expiresAt = issuedAt + original.seconds * 1000;
      clock.mockReturnValue(expiresAt - 1);
      expect((await read(original.bearer)).status).toBe(200);
      clock.mockReturnValue(expiresAt);
      expect((await read(original.bearer)).status).toBe(401);
      const renewed = await issue();
      expect((await read(renewed.bearer)).status).toBe(200);
      expect((await read(original.bearer)).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });
  const rows = async (r: Response) => ((await r.json()) as { orgs?: Array<Record<string, unknown>> }).orgs ?? [];
  it("a listed app's id_token (Gather, with its sign-in nonce) reads the person's view", async () => {
    const r = await call(relatedOrgs.onRequestGet, req('/connect/related-orgs', await idToken('gather-app', 'n-1')));
    expect(r.status).toBe(200);
    expect((await rows(r))[0]).toMatchObject({ orgAgent: ORG });
  });
  it('a member-registered app, or a curated one not listing the route, is refused', async () => {
    for (const aud of ['member-app', 'demo-web']) {
      expect((await call(relatedOrgs.onRequestGet, req('/connect/related-orgs', await idToken(aud)))).status).toBe(401);
    }
  });
  it('the Home session still reads the person view', async () => {
    expect((await call(relatedOrgs.onRequestGet, req('/connect/related-orgs', await homeSession()))).status).toBe(200);
  });
});

describe('routes refuse an app token unless the app is listed for them', () => {
  // gather-app is curated but lists only related-orgs and app-invite; member-app is member-registered; demo-web lists nothing.
  const unlisted = async () => [await idToken('gather-app'), await idToken('gather-app', 'n'), await idToken('member-app'), await idToken('demo-web')];
  it('findable (GET and POST)', async () => {
    for (const t of await unlisted()) {
      expect((await call(findable.onRequestGet, req('/connect/findable', t))).status).toBe(401);
      expect((await call(findable.onRequestPost, req('/connect/findable', t, { method: 'POST', body: JSON.stringify({ email: false }) }))).status).toBe(401);
    }
    expect((await call(findable.onRequestGet, req('/connect/findable', await homeSession()))).status).toBe(200);
  });
  it('friend-invite (send, and the inviter list)', async () => {
    for (const t of await unlisted()) {
      expect((await call(friendInvite.onRequestPost, req('/connect/friend-invite/email', t, { method: 'POST', body: JSON.stringify({ email: 'a@b.org' }) }))).status).toBe(401);
      expect((await call(friendInvite.onRequestGet, req('/connect/friend-invite/email', t))).status).toBe(401);
    }
  });
  it('inbox, library, channels', async () => {
    for (const t of await unlisted()) {
      expect((await call(inbox.onRequestGet, req('/connect/inbox', t))).status).toBe(401);
      expect((await call(library.onRequestGet, req('/connect/library', t))).status).toBe(401);
      expect((await call(channels.onRequestGet, req(`/connect/channels?communityId=${ORG}`, t))).status).toBe(401);
    }
  });
  it('a listed app passes the bearer check on its routes (what happens next is the route\'s own business)', async () => {
    expect((await call(library.onRequestGet, req('/connect/library', await idToken('skills-app')))).status).not.toBe(401);
    expect((await call(inbox.onRequestGet, req('/connect/inbox', await idToken('uupg-tracker')))).status).not.toBe(401);
  });
  it('uupg alliance request', async () => {
    const h = (uupg as Record<string, unknown>).onRequestPost as (c: unknown) => Promise<Response>;
    for (const t of await unlisted()) {
      const r = await call(h, req('/connect/uupg-alliance-request', t, { method: 'POST', body: JSON.stringify({ action: 'request', org: ORG, alliance: ORG }) }));
      expect(r.status).not.toBe(200);
    }
  });
});

describe('profile-proposal — a suggestion confers nothing, so any registered app may leave one', () => {
  it('accepts a member-registered app token for POST; the read-back is the Home session only', async () => {
    const r = await call(profileProposal.onRequestPost, req('/connect/profile-proposal', await idToken('member-app'), { method: 'POST', body: JSON.stringify({ firstName: 'Ada' }) }));
    expect(r.status).toBe(200);
    const { token } = (await r.json()) as { token: string };
    expect((await call(profileProposal.onRequestGet, req(`/connect/profile-proposal?token=${token}`, await idToken('member-app')))).status).toBe(401);
  });
});
