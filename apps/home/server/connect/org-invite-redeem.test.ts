import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateBrokerKeypair, mintAgentSession } from '@agenticprimitives/connect';
import { resolveOrigin } from '../_lib/origin';

// GC audit 2026-11-25, C-1 (security audit H-02, reopened). The invitation record lives in the ORGANIZATION's vault
// and any steward of that organization writes it, `emailHash` included. The redeem route used to mint a custody-grade
// session for the account that hash derives — so a signed-in person could write an invitation naming a victim's email,
// redeem it, and hold a session the key service signs for as the victim. The route now mints nothing: it hands the
// steward's pre-signed grant to the session whose account the grant names, and to no one else.
const ORG = '0x00000000000000000000000000000000000000aa';
const INVITED = '0x1111111111111111111111111111111111111111';
const MALLORY = '0x2222222222222222222222222222222222222222';
const TOKEN = 'ab'.repeat(20);
const GRANT = { delegator: ORG, delegate: INVITED, signature: '0x01' };
const base = 'https://home.test/connect/org-invite/redeem';

const store = new Map<string, Record<string, unknown>>();
const writes: Array<{ key: string; value: Record<string, unknown> }> = [];
vi.mock('../lib/org-vault', () => ({
  orgVault: async () => ({
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: Record<string, unknown>) => { writes.push({ key: k, value: v }); },
  }),
}));

let env: any;
let iss: string;
let onRequestPost: (ctx: any) => Promise<Response>;

async function homeSession(sa: string): Promise<string> {
  const { getServer } = await import('../_lib/server-broker');
  const { signer } = await getServer(env);
  return mintAgentSession(
    {
      sub: `eip155:84532:${sa}` as any,
      principal: { kind: 'oidc', id: 'email#x', assurance: 'onchain-confirmed', role: 'custody-grade' } as any,
      assurance: 'onchain-confirmed',
      aud: 'demo-sso',
      iss,
      ttlSeconds: 3600,
    },
    signer,
  );
}

const post = (body: unknown, bearer?: string) =>
  onRequestPost({
    request: new Request(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }),
    env,
  });

beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  env = {
    AUTH_CODES: { get: async () => null, put: async () => {}, delete: async () => {} },
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    BROKER_KID: 'test-broker',
    DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://localhost:0',
  };
  iss = resolveOrigin(new Request(base), env);
  ({ onRequestPost } = await import('./org-invite-redeem'));
});

beforeEach(() => {
  store.clear();
  writes.length = 0;
  // What an attacker who stewards ORG can write: any email hash, any expiry, a grant to whoever they like.
  store.set(`org.invite:${TOKEN}`, { emailHash: 'f'.repeat(64), expiresAt: Date.now() + 60_000, memberAccessDelegation: GRANT });
});

describe('/connect/org-invite/redeem', () => {
  it('the link alone opens nothing: no session, no token, whatever email hash the record names', async () => {
    const r = await post({ token: TOKEN, org: ORG });
    const d = (await r.json()) as Record<string, unknown>;
    expect(r.status).toBe(200);
    expect(d).toEqual({ status: 'needs-otp', org: ORG });
    expect(writes).toHaveLength(0);
  });

  it('never returns a session, to anyone', async () => {
    for (const bearer of [undefined, await homeSession(MALLORY), await homeSession(INVITED)]) {
      const d = (await (await post({ token: TOKEN, org: ORG }, bearer)).json()) as Record<string, unknown>;
      expect(d).not.toHaveProperty('token');
      expect(d.status).not.toBe('issued');
    }
  });

  it("another signed-in home gets neither the grant nor a mark on the organization's record", async () => {
    const r = await post({ token: TOKEN, org: ORG }, await homeSession(MALLORY));
    const d = (await r.json()) as Record<string, unknown>;
    expect(d).toEqual({ status: 'not-invited', org: ORG });
    expect(writes).toHaveLength(0);
  });

  it('the invited home, signed in, collects its own grant and the record is marked redeemed by it', async () => {
    const r = await post({ token: TOKEN, org: ORG }, await homeSession(INVITED));
    const d = (await r.json()) as Record<string, unknown>;
    expect(d).toMatchObject({ ok: true, status: 'granted', org: ORG, memberAccessDelegation: GRANT });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.value).toMatchObject({ status: 'redeemed', agent: INVITED });
    expect(Object.keys(writes[0]!.value).sort()).toEqual(['agent', 'redeemedAt', 'status']);
  });

  it('a forged or foreign session is no session', async () => {
    const d = (await (await post({ token: TOKEN, org: ORG }, 'not.a.session')).json()) as Record<string, unknown>;
    expect(d).toEqual({ status: 'needs-otp', org: ORG });
  });

  it('an expired, declined or missing invitation is refused for the invited home too', async () => {
    const s = await homeSession(INVITED);
    store.set(`org.invite:${TOKEN}`, { expiresAt: Date.now() - 1, memberAccessDelegation: GRANT });
    expect((await post({ token: TOKEN, org: ORG }, s)).status).toBe(404);
    store.set(`org.invite:${TOKEN}`, { status: 'declined', memberAccessDelegation: GRANT });
    expect((await post({ token: TOKEN, org: ORG }, s)).status).toBe(409);
    store.clear();
    expect((await post({ token: TOKEN, org: ORG }, s)).status).toBe(404);
  });

  it('the source mints no session and derives no account from the record', () => {
    const src = readFileSync(new URL('./org-invite-redeem.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src).not.toMatch(/mintAgentSession|resolveKmsAgent|recordEmailFacetByHash|emailHash/);
  });
});
