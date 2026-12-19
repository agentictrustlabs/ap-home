import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { CHAIN_ID } from '../../src/lib/chain';
import { askAsMeCaveats, siteCaveats } from '../../src/lib/delegation';
import { wireRef } from '../oidc/app-grant-row';
import { onRequestGet, onRequestPost } from './app-grants';

const fixture = vi.hoisted(() => ({
  owner: '0x1111111111111111111111111111111111111111' as const,
  app: '0x2222222222222222222222222222222222222222' as const,
  verify: vi.fn(),
}));
vi.mock('../../src/whitelabel/config', async original => {
  const config = await original<typeof import('../../src/whitelabel/config')>();
  const app = {
    client_id: 'local', redirect_uris: ['https://app.test'], name: 'Local',
    delegate: fixture.app, allowed_delegation_templates: ['site-login', 'ask-as-me'],
  };
  const shared = { ...app, client_id: 'shared', delegate: '0x3333333333333333333333333333333333333333' };
  return { ...config, whitelabel: { ...config.whitelabel, relyingApps: [app, shared, { ...shared, client_id: 'also' }] } };
});
vi.mock('../_lib/server-broker', () => ({ getServer: async () => ({ jwks: {} }), ownIssuer: () => 'https://home.test' }));
vi.mock('@agenticprimitives/connect', () => ({ importJwks: async () => [] }));
vi.mock('../_lib/home-session', () => ({
  verifySession: async (token: string) => ({ ok: token !== 'invalid', session: {
    sub: `eip155:${token === 'foreign' ? CHAIN_ID + 1 : CHAIN_ID}:${fixture.owner}`,
    principal: { role: token === 'login' ? 'login-grade' : 'custody-grade' },
    assurance: token === 'unverified' ? 'unverified' : 'onchain-confirmed',
  } }),
}));
vi.mock('../_lib/verify-delegation', () => ({ verifyDelegation: fixture.verify }));

const clientId = 'local';
const key = 'app-grants:' + fixture.owner;
const cache = new Map<string, string>();
const env = { AUTH_CODES: {
  get: async (k: string) => cache.get(k) ?? null,
  put: async (k: string, value: string) => { cache.set(k, value); },
  delete: async (k: string) => { cache.delete(k); },
} } as never;
const request = (token: string, body?: unknown) => new Request('https://home.test/connect/app-grants', {
  method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers: { authorization: 'Bearer ' + token },
});
const post = (body: unknown, token = 'owner') => onRequestPost({ env, request: request(token, body) });
const get = async () => {
  const response = await onRequestGet({ env, request: request('owner') });
  expect(response.headers.get('cache-control')).toContain('no-store');
  return response.json();
};
const make = (template = 'site-login', until = Math.floor(Date.now() / 1000) + 600) => {
  const delegation = {
    delegator: fixture.owner, delegate: fixture.app, authority: ROOT_AUTHORITY, signature: '0x03' as const, salt: '7',
    caveats: template === 'site-login' ? siteCaveats(until) : askAsMeCaveats(until, fixture.owner),
  };
  return { template, ref: wireRef(delegation), delegation };
};

beforeEach(() => {
  cache.clear();
  fixture.verify.mockReset().mockImplementation(async (_env, delegation) => ({ ok: true, digest: wireRef(delegation) }));
});

describe('owner-assisted recovery of an existing app grant', () => {
  it.each(['site-login', 'ask-as-me'])('shows %s for revocation without importing authority to renew or skip consent', async template => {
    const restore = make(template);
    const delegation = { ...restore.delegation, unrelated: 'omit-me' };
    const r = await post({ clientId, restore: { ...restore, delegation } });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toContain('no-store');
    expect([...cache.keys()]).toEqual([key]);
    expect(cache.get(key)).not.toMatch(/omit-me|origins|termsDigest|remembered|selfVault/);
    expect((await get()).grants).toMatchObject([{ clientId, ...restore, restoredRef: restore.ref, askEveryTime: true }]);
    expect(fixture.verify).toHaveBeenCalledTimes(2);
  });

  it('requires a custody session on this estate', async () => {
    const body = { clientId, restore: make() };
    expect((await post(body, 'invalid')).status).toBe(401);
    for (const token of ['foreign', 'unverified', 'login']) expect((await post(body, token)).status).toBe(403);
    expect(cache.size).toBe(0);
    expect(fixture.verify).not.toHaveBeenCalled();
  });

  it('refuses mixed edits, unknown apps, ambiguous delegates, changed scopes, and foreign owners before verification', async () => {
    const restore = make();
    expect((await post({ clientId, restore, forget: true })).status).toBe(400);
    const shared = { ...restore.delegation, delegate: '0x3333333333333333333333333333333333333333' as const };
    const caveats = restore.delegation.caveats;
    for (const body of [
      { clientId: 'unknown', restore },
      { clientId: 'shared', restore: { ...restore, delegation: shared, ref: wireRef(shared) } },
      ...[null, make('site-login', 1), { ...restore, template: 'act-as-me' }, { ...restore, template: 'ask-as-me' },
        { ...restore, terms: {} }, { ...restore, ref: '0x' + '12'.repeat(32) },
        ...[{ delegator: fixture.app }, { delegate: fixture.owner }, { salt: '-1' }, { authority: '0x01' }, { signature: '0x' },
          { caveats: [null] }, { caveats: caveats.slice(0, 2) }, { caveats: [{ ...caveats[0], args: '0xab' }, ...caveats.slice(1)] },
        ].map(change => ({ ...restore, delegation: { ...restore.delegation, ...change } })),
      ].map(restore => ({ clientId, restore })),
    ]) expect((await post(body)).status).toBe(422);
    expect(fixture.verify).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);
  });

  it('leaves existing rows intact on a collision or at capacity', async () => {
    const body = { clientId, restore: make() };
    for (const rows of [[{ clientId }], Array.from({ length: 50 }, (_, i) => ({ clientId: 'app-' + i }))]) {
      cache.set(key, JSON.stringify(rows));
      expect((await post(body)).status).toBe(409);
      expect(cache.get(key)).toBe(JSON.stringify(rows));
    }
  });

  it('refuses an unverifiable grant and reports a later chain failure without disclosing or dropping the wire', async () => {
    const body = { clientId, restore: make() };
    fixture.verify.mockResolvedValueOnce({ ok: false, reason: 'delegation is revoked' });
    fixture.verify.mockResolvedValueOnce({ ok: true, digest: 'wrong digest' });
    fixture.verify.mockRejectedValueOnce(new Error('private details'));
    for (let i = 0; i < 3; ++i) expect((await post(body)).status).toBe(422);
    expect(cache.size).toBe(0);
    expect((await post(body)).ok).toBe(true);
    const original = cache.get(key);
    fixture.verify.mockRejectedValueOnce(new Error('private details'));
    expect(await get()).toEqual({ ok: false, incomplete: true, grants: [], rememberedSignIns: [] });
    expect(cache.get(key)).toBe(original);
    expect((await get()).grants).toHaveLength(1);
    fixture.verify.mockResolvedValueOnce({ ok: false, reason: 'delegation is revoked' });
    expect(await get()).toEqual({ ok: true, grants: [], rememberedSignIns: [] });
  });

  it('preserves the signed digest on rotation of a restored row', async () => {
    const restore = make();
    expect((await post({ clientId, restore })).ok).toBe(true);
    const original = cache.get(key);
    expect((await post({ clientId, delegation: { ...restore.delegation, salt: '99' } })).status).toBe(422);
    expect(cache.get(key)).toBe(original);
    expect((await post({ clientId, delegation: { ...restore.delegation, signature: '0xab' } })).ok).toBe(true);
    expect((await get()).grants[0].delegation.signature).toBe('0xab');
  });
});
