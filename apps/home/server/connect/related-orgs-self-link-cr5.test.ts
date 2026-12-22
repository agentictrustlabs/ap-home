/**
 * Audit 2026-12-02 CR-5 (P5-1 step 2) — a `self` link ("this agent is another name of mine") is a custody claim. The
 * bearer write stores one only when the session's own credential custodies the linked agent on chain; the `for=` view
 * of another person's tree likewise. The custody read is stubbed (its own tests pin it); everything else is real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const PERSON = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const MINE = '0x1234567890123456789012345678901234567890';
const VICTIM = '0x9999999999999999999999999999999999999999';

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ jwks: { keys: [] } }),
  resolveOrigin: () => 'https://home.test',
  ownIssuer: () => 'https://home.test',
}));
vi.mock('@agenticprimitives/connect', () => ({
  importJwks: async () => [],
  verifyAgentSession: async () => ({ ok: true, session: { sub: `eip155:1:${PERSON}`, principal: { kind: 'passkey', id: `0x${'aa'.repeat(32)}`, assurance: 'onchain-confirmed', role: 'custody-grade' } } }),
}));
const custodied = new Set<string>();
vi.mock('../_lib/session-custody', () => ({
  currentPasskey: async (_env: unknown, sub: string, digest: string) => digest === '0x' + 'aa'.repeat(32) && (sub === 'eip155:1:' + PERSON),

  sessionCustodies: async (_env: unknown, _s: unknown, _t: unknown, _o: unknown, account: string) => custodied.has(account.toLowerCase()),
}));
vi.mock('../lib/relationships-doc', () => ({
  mergeRelationshipEntry: async () => ({ ok: true }),
  readRelationshipsDoc: async () => null,
}));

import { onRequestGet, onRequestPost } from './related-orgs';

let store: Map<string, string>;
const ctx = (request: Request) =>
  ({ request, env: { AUTH_CODES: { async get(k: string) { return store.get(k) ?? null; }, async put(k: string, v: string) { store.set(k, v); }, async delete(k: string) { store.delete(k); } } } }) as never;
const writeSelf = (orgAgent: string) =>
  onRequestPost(ctx(new Request('https://home.test/connect/related-orgs', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
    body: JSON.stringify({ person: PERSON, orgAgent, kind: 'person', relationship: 'self', orgName: 'another me' }),
  })));

beforeEach(() => { store = new Map(); custodied.clear(); });

describe('a self link needs on-chain custody of the linked agent (audit CR-5)', () => {
  it('refuses a self link to an agent the session credential does not custody — nothing is stored', async () => {
    const r = await writeSelf(VICTIM);
    expect(r.status).toBe(403);
    expect(store.get(`related:${PERSON}:${VICTIM}`)).toBeUndefined();
  });

  it('stores a self link to an agent the session credential custodies', async () => {
    custodied.add(MINE);
    const r = await writeSelf(MINE);
    expect(r.status).toBe(200);
    expect(JSON.parse(store.get(`related:${PERSON}:${MINE}`)!).relationship).toBe('self');
  });

  it('a stored self link alone does not open another person\'s tree through for=', async () => {
    store.set(`related:${PERSON}:${VICTIM}`, JSON.stringify({ orgAgent: VICTIM, kind: 'person', relationship: 'self' }));
    store.set(`related-idx:${VICTIM}`, JSON.stringify(['0x5555555555555555555555555555555555555555']));
    const r = await onRequestGet(ctx(new Request(`https://home.test/connect/related-orgs?for=${VICTIM}`, { headers: { authorization: 'Bearer t' } })));
    expect(r.status).toBe(403);
  });
});
