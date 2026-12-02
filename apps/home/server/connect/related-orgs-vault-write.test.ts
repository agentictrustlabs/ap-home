/**
 * THE VAULT IS THE RECORD (2026-12-02). alice-dues-fund.treasury's steward link was written to this Home's KV at 22:15Z
 * and never reached her `relationships.data` — her signing session had lapsed, the vault answered `session_leaf_required`,
 * the merge was best-effort with its response dropped, and the Home answered ok. Her agent reads the vault and found no
 * treasury. The write is now checked: a failure is reported (502, `vault_write_failed`), never swallowed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const PERSON = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3';
const TREASURY = '0x3d1f1efe96b27957edf95100a90ec482ca6063d9';
const REFUSED = 'session_leaf_required — interactions vault access needs a re-enable to custody the DEL-001 session leaf (server-mint retired — CRIT-2)';

vi.mock('../_lib/server-broker', () => ({ getServer: async () => ({ jwks: { keys: [] } }), resolveOrigin: () => 'https://home.test', ownIssuer: () => 'https://home.test' }));
vi.mock('@agenticprimitives/connect', () => ({
  importJwks: async () => [],
  verifyAgentSession: async () => ({ ok: true, session: { sub: `eip155:34348:${PERSON}`, principal: { kind: 'siwe-eoa', id: '0x1111111111111111111111111111111111111111', assurance: 'onchain-confirmed', role: 'custody-grade' } } }),
}));
vi.mock('../_lib/session-custody', () => ({ sessionCustodies: async () => true }));

import { onRequestPost } from './related-orgs';
import { mergeRelationshipEntry } from '../lib/relationships-doc';

let store: Map<string, string>;
let vaultAnswer: { status: number; body: Record<string, unknown> };
const realFetch = globalThis.fetch;
beforeEach(() => {
  store = new Map();
  vaultAnswer = { status: 200, body: { ok: true } };
  globalThis.fetch = (async (url: string | URL) => {
    if (String(url).includes('/relationships.merge')) return new Response(JSON.stringify(vaultAnswer.body), { status: vaultAnswer.status });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const env = { A2A_CUSTODY_URL: 'https://runtime.test', AUTH_CODES: { async get(k: string) { return store.get(k) ?? null; }, async put(k: string, v: string) { store.set(k, v); }, async delete(k: string) { store.delete(k); } } };
const post = () => onRequestPost({ request: new Request('https://home.test/connect/related-orgs', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
  body: JSON.stringify({ person: PERSON, orgAgent: TREASURY, orgName: 'alice-dues-fund.treasury', kind: 'person-treasury', relationship: 'steward', parent: PERSON, purpose: 'treasury', requestedBy: 'provision-estate-fixtures' }),
}), env } as never);

describe('mergeRelationshipEntry', () => {
  it('answers ok only when the vault took it', async () => {
    expect(await mergeRelationshipEntry(env, PERSON, 't', { org: TREASURY })).toEqual({ ok: true });
  });
  it('a refusal (the live one) comes back with its reason', async () => {
    vaultAnswer = { status: 409, body: { ok: false, error: REFUSED } };
    expect(await mergeRelationshipEntry(env, PERSON, 't', { org: TREASURY })).toEqual({ ok: false, error: REFUSED });
  });
  it('no runtime, no session ⇒ said, not silently skipped', async () => {
    expect(await mergeRelationshipEntry({}, PERSON, 't', { org: TREASURY })).toMatchObject({ ok: false });
    expect(await mergeRelationshipEntry(env, PERSON, '', { org: TREASURY })).toMatchObject({ ok: false });
  });
});

describe('POST /connect/related-orgs', () => {
  it('the vault took the link ⇒ ok, vault written', async () => {
    const r = await post();
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, vault: 'written' });
  });
  it('NEGATIVE: the vault refused ⇒ 502 vault_write_failed with the reason — not ok', async () => {
    vaultAnswer = { status: 409, body: { ok: false, error: REFUSED } };
    const r = await post();
    expect(r.status).toBe(502);
    const out = await r.json() as { ok: boolean; code: string; error: string; projected: boolean };
    expect(out).toMatchObject({ ok: false, code: 'vault_write_failed', projected: true });
    expect(out.error).toContain('session_leaf_required');
  });
});
