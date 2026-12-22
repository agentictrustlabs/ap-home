// /connect/received-delegations returns the member roster (`delegated-idx:<org>`) of each organization the caller
// STEWARDS. The caller's own writes (their vault relationships doc, their `related:<person>:<org>` link) only nominate
// organizations; each is kept only when its org→person stewardship wire verifies on chain. A steward link someone wrote
// for an organization they do not steward reads nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PERSON = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const MINE = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const THEIRS = '0x7777777777777777777777777777777777777777';
const h = vi.hoisted(() => ({ doc: { value: null as unknown }, verified: [] as string[] }));

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ jwks: { keys: [] } }),
  resolveOrigin: () => 'https://home.test',
  ownIssuer: () => () => true,
}));
vi.mock('@agenticprimitives/connect', () => ({ importJwks: async () => [] }));
vi.mock('../_lib/home-session', () => ({ verifySession: async () => ({ ok: true, session: { sub: `eip155:1:${PERSON}` } }) }));
vi.mock('../lib/relationships-doc', () => ({ readRelationshipsDoc: async () => h.doc.value }));
// The chain: only a wire whose signature is 'real' verifies (stands in for ERC-1271 + shape + unrevoked).
vi.mock('../_lib/verify-stewardship', () => ({
  verifyStewardship: async (_e: unknown, org: string, person: string, wire: { delegator?: string; delegate?: string; signature?: string } | null) => {
    const ok = !!wire && wire.signature === 'real' && wire.delegator === org && wire.delegate === person;
    if (ok) h.verified.push(org);
    return ok;
  },
}));

import { onRequestGet } from './received-delegations';

let store: Map<string, string>;
const env = { AUTH_CODES: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); }, delete: async () => {} } };
const read = async () => {
  const r = await onRequestGet({ request: new Request('https://home.test/connect/received-delegations', { headers: { authorization: 'Bearer t' } }), env } as never);
  return ((await r.json()) as { received: Array<{ viaOrg: string }> }).received;
};

beforeEach(() => {
  store = new Map();
  h.doc.value = null;
  h.verified.length = 0;
  store.set(`delegated-idx:${MINE}`, JSON.stringify([{ orgAgent: '0xaaaa', orgName: 'a member' }]));
  store.set(`delegated-idx:${THEIRS}`, JSON.stringify([{ orgAgent: '0xbbbb', orgName: 'someone else’s member' }]));
});

describe('/connect/received-delegations — the roster of organizations the caller provably stewards', () => {
  it('reports an unavailable configured relationships source before consulting any cached steward link', async () => {
    store.set(`related-idx:${PERSON}`, JSON.stringify([MINE]));
    store.set(`related:${PERSON}:${MINE}`, JSON.stringify({ stewardshipDelegation: { delegator: MINE, delegate: PERSON, signature: 'real' } }));
    const request = new Request('https://home.test/connect/received-delegations', { headers: { authorization: 'Bearer t' } });
    const r = await onRequestGet({ request, env: { ...env, A2A_CUSTODY_URL: 'https://runtime.invalid' } } as never);
    expect(await r.json()).toEqual({ received: [], incomplete: true });
    expect(h.verified).toEqual([]);
  });

  it('KV path: a self-written steward link with no wire (or a forged one) reads nothing; a real wire reads the roster', async () => {
    store.set(`related-idx:${PERSON}`, JSON.stringify([MINE, THEIRS]));
    store.set(`related:${PERSON}:${MINE}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: { delegator: MINE, delegate: PERSON, signature: 'real' } }));
    store.set(`related:${PERSON}:${THEIRS}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: { delegator: THEIRS, delegate: PERSON, signature: 'forged' } }));
    const rows = await read();
    expect(rows.map((r) => r.viaOrg)).toEqual([MINE]);
  });

  it('vault-doc path: an entry the person wrote for an organization they do not steward reads nothing', async () => {
    h.doc.value = {
      orgs: {
        [MINE]: { relationship: 'steward', delegations: [{ delegator: MINE, delegate: PERSON, signature: 'real' }] },
        [THEIRS]: { relationship: 'steward' },
      },
    };
    const rows = await read();
    expect(rows.map((r) => r.viaOrg)).toEqual([MINE]);
  });

  it('vault-doc path: falls back to the KV link wire when the doc entry carries none', async () => {
    h.doc.value = { orgs: { [MINE]: { relationship: 'steward' } } };
    store.set(`related:${PERSON}:${MINE}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: { delegator: MINE, delegate: PERSON, signature: 'real' } }));
    expect((await read()).map((r) => r.viaOrg)).toEqual([MINE]);
  });

  it('a member link is never a candidate', async () => {
    store.set(`related-idx:${PERSON}`, JSON.stringify([MINE]));
    store.set(`related:${PERSON}:${MINE}`, JSON.stringify({ relationship: 'member', stewardshipDelegation: { delegator: MINE, delegate: PERSON, signature: 'real' } }));
    expect(await read()).toEqual([]);
    expect(h.verified).toEqual([]);
  });
});
