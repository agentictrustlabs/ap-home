// /connect/session-token: an app's token mints for that app only; a Home session still mints for any registered client.
import { describe, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintAgentSession, mintIdToken, publishJwks } from '@agenticprimitives/connect';

const ISS = 'https://home.test';
const SA = '0x0569d24a04cddbd3d530f6d7f7513f99c52e65c2';
const SUB = `eip155:34348:${SA}` as Parameters<typeof mintIdToken>[0]['sub'];
const signer = await generateBrokerKeypair();
const jwks = await publishJwks([signer]);

// This route fixture has an active passkey only for its signed-in test subjects.
vi.mock('../_lib/session-custody', async (original) => ({
  ...await original<typeof import('../_lib/session-custody')>(),
  currentPasskey: async (_env: unknown, sub: string, digest: string) => digest === '0x' + 'ab'.repeat(32) && (sub === SUB),
}));
vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ jwks, signer, directory: { agent: async () => null } }),
  ownIssuer: () => (iss: string) => iss === ISS,
  resolveOrigin: () => ISS,
}));
vi.mock('../_lib/oidc-registry', async (orig) => ({
  ...(await orig<typeof import('../_lib/oidc-registry')>()),
  resolveClient: async (_e: unknown, id: string) => (['gather-app', 'other-app', 'family-field'].includes(id) ? { clientId: id } : null),
}));

import { onRequestPost } from './session-token';

const post = (token: string, client_id: string) =>
  onRequestPost({ request: new Request(`${ISS}/connect/session-token`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ client_id }) }), env: { DEMO_SSO_AUD: 'demo-sso', AUTH_CODES: { get: async () => null } } } as never);
const claimsOf = (jwt: string) => JSON.parse(atob(jwt.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { aud: string; exp: number };
const audOf = (jwt: string) => claimsOf(jwt).aud;

describe('/connect/session-token', () => {
  it('REFUSES to turn one app’s token into another app’s', async () => {
    const appToken = await mintIdToken({ iss: ISS, sub: SUB, aud: 'family-field', ttlSeconds: 600, nonce: 'n' }, signer);
    const r = await post(appToken, 'gather-app');
    expect(r.status).toBe(403);
    expect(await r.json()).not.toHaveProperty('id_token');
  });
  it('renews an app’s token for the same app, when its curated entry lists session-token (Family Field)', async () => {
    const appToken = await mintIdToken({ iss: ISS, sub: SUB, aud: 'family-field', ttlSeconds: 600, nonce: 'n' }, signer);
    const r = await post(appToken, 'family-field');
    expect(r.status).toBe(200);
    expect(audOf(((await r.json()) as { id_token: string }).id_token)).toBe('family-field');
  });
  it('refuses an app whose curated entry does not list session-token (home_api_bearer)', async () => {
    const appToken = await mintIdToken({ iss: ISS, sub: SUB, aud: 'gather-app', ttlSeconds: 600, nonce: 'n' }, signer);
    expect((await post(appToken, 'gather-app')).status).toBe(401);
  });
  it('mints for any registered client from the person’s Home session', async () => {
    const session = await mintAgentSession({ sub: SUB, principal: { kind: 'email', id: 'h', assurance: 'asserted', role: 'login-grade' }, assurance: 'asserted', aud: 'demo-sso', iss: ISS, ttlSeconds: 120 } as Parameters<typeof mintAgentSession>[0], signer);
    const r = await post(session, 'other-app');
    expect(r.status).toBe(200);
    expect(audOf(((await r.json()) as { id_token: string }).id_token)).toBe('other-app');
  });
  it('refuses an unregistered client and a junk token', async () => {
    const appToken = await mintIdToken({ iss: ISS, sub: SUB, aud: 'gather-app', ttlSeconds: 600 }, signer);
    expect((await post(appToken, 'nobody')).status).toBe(400);
    expect((await post('not-a-jwt', 'gather-app')).status).toBe(401);
  });
  it('a renewal never outlives the app token it came from', async () => {
    const appToken = await mintIdToken({ iss: ISS, sub: SUB, aud: 'family-field', ttlSeconds: 600, nonce: 'n' }, signer);
    const r = await post(appToken, 'family-field');
    const out = (await r.json()) as { id_token: string; expires_in: number };
    expect(out.expires_in).toBeLessThanOrEqual(600);
    expect(claimsOf(out.id_token).exp).toBeLessThanOrEqual(claimsOf(appToken).exp);
  });
  it('a chain of renewals ends with the original sign-in', async () => {
    let token = await mintIdToken({ iss: ISS, sub: SUB, aud: 'family-field', ttlSeconds: 120, nonce: 'n' }, signer);
    const end = claimsOf(token).exp;
    for (let i = 0; i < 5; i++) {
      const out = (await (await post(token, 'family-field')).json()) as { id_token: string };
      token = out.id_token;
      expect(claimsOf(token).exp).toBeLessThanOrEqual(end);
    }
  });
  it('the person’s Home session still mints the full hour', async () => {
    const home = await mintAgentSession({ sub: SUB, principal: { kind: 'passkey', id: '0x' + 'ab'.repeat(32), assurance: 'onchain-confirmed', role: 'custody-grade' } as never, assurance: 'onchain-confirmed', aud: 'demo-sso', iss: ISS, ttlSeconds: 120 }, signer);
    const out = (await (await post(home, 'gather-app')).json()) as { expires_in: number };
    expect(out.expires_in).toBe(3600);
  });
});

describe('app-scoped credential sessions (spec 448 rule 3)', () => {
  const appSession = (aud: string) => mintAgentSession({
    sub: SUB, principal: { kind: 'email', id: 'h', assurance: 'asserted', role: 'login-grade' },
    assurance: 'asserted', aud, iss: ISS, ttlSeconds: 120,
  } as Parameters<typeof mintAgentSession>[0], signer);

  it('preserves same-client renewal without granting a token for another app', async () => {
    const token = await appSession('other-app');
    expect((await post(token, 'other-app')).status).toBe(200);
    expect((await post(token, 'family-field')).status).toBe(403);
  });

  it('requires explicit curated route permissions before reading owner data', async () => {
    const session = await appSession('other-app');
    const idToken = await mintIdToken({ iss: ISS, sub: SUB, aud: 'other-app', ttlSeconds: 120, nonce: 'n' }, signer);
    const routes = [await import('./channels'), await import('./library'), await import('./related-orgs')];
    for (const route of routes) for (const token of [session, idToken]) {
      const request = new Request(ISS + '/connect/protected', { headers: { authorization: 'Bearer ' + token } });
      const response = await route.onRequestGet({ request, env: { AUTH_CODES: { get: async () => null } } } as never);
      expect(response.status).toBe(401);
    }
  });

  it('never lets a client_id choose the audience for the owner grant graph', async () => {
    const { onRequestGet } = await import('./received-delegations');
    const request = new Request(ISS + '/connect/received-delegations?client_id=gather-app', {
      headers: { authorization: 'Bearer ' + await appSession('gather-app') },
    });
    const result = await onRequestGet({ request, env: { AUTH_CODES: { get: async () => null } } } as never);
    expect(result.status).toBe(401);
  });
});
