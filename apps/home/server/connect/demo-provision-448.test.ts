// Spec 448 §D / §0 — demo-provision provisions an account only when the persona's key custodies it ON CHAIN (the
// roster's `custodies` is a hint), and the grant-store calls it makes carry a demo-marked Home session for that account.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateBrokerKeypair } from '@agenticprimitives/connect';
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { FakeChain } from '../_lib/fake-chain.test-support';
import { onRequestPut } from './demo-provision';

const ALICE = '0x1111111111111111111111111111111111111111';
const ALICE_KEY = `0x${'11'.repeat(32)}` as Hex;
const ORG = '0x3333333333333333333333333333333333333333';
const HINT_ONLY = '0x6666666666666666666666666666666666666666';
const A2A = 'https://runtime.test';

let base: Record<string, unknown>;
const grantBodies: { url: string; body: Record<string, unknown> }[] = [];
beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  base = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)), BROKER_KID: 'k', DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://chain.test', A2A_CUSTODY_URL: A2A, DEMO_SIGNER_SECRET: 's3cret', ESTATE_STAGE: 'development', DEMO_PERSONAS_ENABLED: 'true',
    DEMO_PERSONA_KEYS: JSON.stringify({ alice: { sa: ALICE, eoaPrivateKey: ALICE_KEY, custodies: [{ sa: HINT_ONLY, name: 'Hinted' }] } }),
  };
});
beforeEach(() => {
  grantBodies.length = 0;
  const chain = new FakeChain();
  chain.account(ALICE, { custodians: [privateKeyToAccount(ALICE_KEY).address] });
  chain.account(ORG, { custodians: [privateKeyToAccount(ALICE_KEY).address] });
  chain.account(HINT_ONLY, { custodians: ['0x7777777777777777777777777777777777777777'] });
  chain.install({ other: async (url, init) => {
    if (url.includes('/status')) return new Response(JSON.stringify({}));
    if (url.includes('/agent/interactions-session-key')) return new Response(JSON.stringify({ ok: false }));
    grantBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(JSON.stringify({ ok: true }));
  } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const put = (target: string, env = base) => onRequestPut({ request: new Request('https://home.test/connect/demo-provision', { method: 'PUT', headers: { authorization: 'Bearer s3cret', 'content-type': 'application/json' }, body: JSON.stringify({ handle: 'alice', target, force: true }) }), env: { ...env, AUTH_CODES: {} } } as never);

describe('demo-provision (spec 448 §D)', () => {
  it('refuses to provision when the selected runtime is blank', async () => {
    const r = await put(ORG, { ...base, A2A_CUSTODY_URL: '' });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'runtime_not_configured' });
    expect(grantBodies).toEqual([]);
  });
  it('a roster-hinted account the persona\'s key does not custody on chain is refused', async () => {
    expect((await put(HINT_ONLY)).status).toBe(403);
    expect(grantBodies).toEqual([]);
  });
  it('refuses new grants after personal revocation even while organization custody remains', async () => {
    const changed = new FakeChain();
    changed.account(ALICE, { custodians: [] });
    changed.account(ORG, { custodians: [privateKeyToAccount(ALICE_KEY).address] });
    changed.install({ other: async (url) => { throw new Error(`Unexpected call to ${url}`); } });
    for (const target of ['', ALICE, ORG]) expect((await put(target)).status).toBe(403);
    expect(grantBodies).toEqual([]);
  });
  it('a custodied organization is provisioned, and every grant-store call carries a demo-marked session for it', async () => {
    expect((await put(ORG)).status).toBe(200);
    const stores = grantBodies.filter((g) => /\/grant(\.delivery\.put)?$/.test(g.url));
    expect(stores.length).toBeGreaterThan(0);
    for (const g of stores) {
      const p = JSON.parse(Buffer.from(String(g.body.session).split('.')[1]!, 'base64url').toString()) as { sub: string; principal: { madeBy?: string } };
      expect(p.sub.toLowerCase().endsWith(ORG)).toBe(true);
      expect(p.principal.madeBy).toBe('demo-persona');
    }
  });
});

it('declines provisioning before issuing a grant with a restricted system key', async () => {
  const env = { ...base, DEMO_PERSONA_KEYS: JSON.stringify({ alice: { sa: ALICE, eoaPrivateKey: ALICE_KEY, systemRole: true } }) };
  const request = new Request('https://home.test/connect/demo-provision', {
    method: 'PUT', headers: { authorization: 'Bearer s3cret' }, body: JSON.stringify({ handle: 'alice' }),
  });
  const response = await onRequestPut({ request, env } as never);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'system_role' });
  expect(grantBodies).toHaveLength(0);
});
