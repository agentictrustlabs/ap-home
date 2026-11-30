/**
 * `/oidc/grant` — the organization's PRIVATE name written by the org-create ceremony (gcid #60).
 *
 * "Create, name it later" from a relying app (Gather27) has no public name to show, so the name the person typed is
 * stored as `org-localname:<org>` and shown to other people as the organization's name. The organization address
 * in that payload is the ceremony page's say-so. These pin that the name is written only for an organization the
 * person verifiably stewards, the same check `/connect/related-orgs` makes for the same record, and that a new
 * host's create still gets its private name.
 *
 * Harness as grant-org-common-name.test.ts: the proofs are stubbed, the KV writes are the real code. The chain is
 * stubbed as in org-membership-admitted.test.ts: a stewardship wire verifies only when its signature says so.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PERSON = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const ORG = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const DELEGATE = '0x89d1000000000000000000000000000000000000';
const ISS = 'https://home.test';
const h = vi.hoisted(() => ({ chainDown: false }));

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ signer: {} }),
  resolveOrigin: () => ISS,
  json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
}));
vi.mock('../_lib/verify-delegation', () => ({ verifyDelegation: async () => ({ ok: true, digest: '0xdigest' }) }));
vi.mock('../_lib/session-ttl', () => ({ idTokenTtl: () => 300 }));
vi.mock('@agenticprimitives/connect', () => ({ mintIdToken: async () => 'id-token', newAuthCode: () => 'code-1' }));
vi.mock('../../src/lib/oidc-clients', () => ({ getClient: () => null }));
vi.mock('../_lib/verify-stewardship', () => ({
  verifyStewardship: async (_e: unknown, org: string, person: string, w: { delegator?: string; delegate?: string; signature?: string } | null) => {
    if (h.chainDown) throw new Error('rpc unreachable');
    return !!w && w.signature === 'real-stewardship' && w.delegator === org && w.delegate === person;
  },
}));

import { onRequestPost } from './grant';

let store: Map<string, string>;
const ctx = (request: Request) =>
  ({
    request,
    env: {
      AUTH_CODES: {
        async get(k: string) { return store.get(k) ?? null; },
        async put(k: string, v: string) { store.set(k, v); },
        async delete(k: string) { store.delete(k); },
      },
    },
  }) as never;

/** Run the org-create ceremony's last step as PERSON, with this `org` payload. The ceremony itself always completes. */
const redeem = async (org: Record<string, unknown>) => {
  store.set('oidc-grant:g1', JSON.stringify({ client_id: 'gather-app', delegate: DELEGATE, nonce: '', agent_name: '', code_challenge: 'c', redirect_uri: 'https://app.test/cb', delegation_template: 'org-create' }));
  const r = await onRequestPost(ctx(new Request(`${ISS}/oidc/grant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ISS },
    body: JSON.stringify({ grant_id: 'g1', delegation: { delegator: PERSON, delegate: DELEGATE }, org }),
  })));
  expect(r.status).toBe(200);
};
const stewardship = (signature = 'real-stewardship') => ({ delegator: ORG, delegate: PERSON, signature, caveats: [] });
/** "Create, name it later": no public name, the typed name as displayName. */
const nameLater = (extra: Record<string, unknown> = {}) => ({ orgAgent: ORG, orgName: '', person: PERSON, purpose: 'related-org', nameLater: true, displayName: 'Grace Church', ...extra });
const NAME_KEY = `org-localname:${ORG}`;

beforeEach(() => { store = new Map(); h.chainDown = false; });

describe('/oidc/grant — the private name of an organization created "name it later"', () => {
  it('a new host’s create writes the private name: the creator holds the grant the new organization signed', async () => {
    await redeem(nameLater({ stewardshipDelegation: stewardship() }));
    expect(JSON.parse(store.get(NAME_KEY)!)).toMatchObject({ name: 'Grace Church', isLocal: true });
    expect(JSON.parse(store.get(`related:${PERSON}:${ORG}`)!)).toMatchObject({ orgAgent: ORG, stewardshipDelegation: stewardship() });
  });

  it('REFUSES to name an organization the person sends no stewardship grant for (the ceremony still completes)', async () => {
    await redeem(nameLater());
    expect(store.has(NAME_KEY)).toBe(false);
  });

  it('REFUSES when the grant sent was not signed by that organization', async () => {
    await redeem(nameLater({ stewardshipDelegation: stewardship('0xforged') }));
    expect(store.has(NAME_KEY)).toBe(false);
    // …or was signed by a different organization.
    await redeem(nameLater({ stewardshipDelegation: { ...stewardship(), delegator: '0x9999999999999999999999999999999999999999' } }));
    expect(store.has(NAME_KEY)).toBe(false);
  });

  it('REFUSES for a person the server saw join that organization as a member, whatever wire they send', async () => {
    store.set(`member-mark:${PERSON}:${ORG}`, JSON.stringify({ via: 'test', at: 1 }));
    await redeem(nameLater({ stewardshipDelegation: stewardship() }));
    expect(store.has(NAME_KEY)).toBe(false);
  });

  it('leaves the name unwritten when the chain cannot be read', async () => {
    h.chainDown = true;
    await redeem(nameLater({ stewardshipDelegation: stewardship() }));
    expect(store.has(NAME_KEY)).toBe(false);
  });

  it('never writes over a private name already recorded, steward or not (as before)', async () => {
    store.set(NAME_KEY, JSON.stringify({ name: 'First Name', isLocal: true, at: 1 }));
    await redeem(nameLater({ stewardshipDelegation: stewardship() }));
    expect(JSON.parse(store.get(NAME_KEY)!).name).toBe('First Name');
  });

  it('writes none when the organization has a public name, or the ceremony was not "name it later" (as before)', async () => {
    await redeem(nameLater({ orgName: 'grace.org', stewardshipDelegation: stewardship() }));
    expect(store.has(NAME_KEY)).toBe(false);
    await redeem(nameLater({ nameLater: false, stewardshipDelegation: stewardship() }));
    expect(store.has(NAME_KEY)).toBe(false);
  });
});
