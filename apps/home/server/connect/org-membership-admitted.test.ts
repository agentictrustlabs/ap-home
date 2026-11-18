// /connect/org-membership records a membership only with the ORGANIZATION's side: its member-access grant to this person
// (org→member, verified on chain) or this person's stewardship of it. The member's own member→org delegation is theirs
// alone, and on it nobody is written onto an organization's roster or into its membership record.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PERSON = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const ORG = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const h = vi.hoisted(() => ({ invite: { value: null as unknown }, calls: [] as Array<{ op: string; payload: Record<string, unknown> }> }));

vi.mock('../_lib/server-broker', () => ({ getServer: async () => ({ jwks: { keys: [] } }), ownIssuer: () => () => true }));
vi.mock('@agenticprimitives/connect', () => ({ importJwks: async () => [] }));
vi.mock('../_lib/home-session', () => ({ verifySession: async () => ({ ok: true, session: { sub: `eip155:1:${PERSON}` } }) }));
vi.mock('@agenticprimitives/agent-naming', () => ({ AgentNamingClient: class { async reverseResolve() { return null; } } }));
vi.mock('../lib/workspace-governor', () => ({ workspaceCheck: async () => ({ workspace: false, governor: null }), notAnOrganization: () => ({}) }));
vi.mock('../lib/org-vault', () => ({ orgVault: async () => ({ get: async () => h.invite.value }) }));
vi.mock('./channels', () => ({
  callInteractions: async (_e: unknown, _org: string, op: string, payload: Record<string, unknown>) => { h.calls.push({ op, payload }); return { status: 200, body: { ok: true } }; },
}));
// The chain: a wire verifies only when its signature is 'real' (stands in for ERC-1271 + window + unrevoked).
vi.mock('../_lib/verify-stewardship', () => ({
  verifyOrgGrantToMember: async (_e: unknown, org: string, member: string, w: { delegator?: string; delegate?: string; signature?: string } | null) =>
    !!w && w.signature === 'real' && w.delegator === org && w.delegate === member,
  verifyStewardship: async (_e: unknown, org: string, person: string, w: { delegator?: string; delegate?: string; signature?: string } | null) =>
    !!w && w.signature === 'real-stewardship' && w.delegator === org && w.delegate === person,
}));

import { onRequestPost } from './org-membership';

let store: Map<string, string>;
const env = { AUTH_CODES: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); }, delete: async () => {} } } as never;
const own = { delegator: PERSON, delegate: ORG, signature: '0xmine' };
const join = (extra: Record<string, unknown> = {}) =>
  onRequestPost({ request: new Request('https://home.test/connect/org-membership', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer t' }, body: JSON.stringify({ org: ORG, delegation: own, ...extra }) }), env } as never);
const wroteNothing = () => {
  expect(store.has(`delegated-idx:${ORG}`)).toBe(false);
  expect(store.has(`related:${PERSON}:${ORG}`)).toBe(false);
  expect(h.calls).toEqual([]);
};

beforeEach(() => { store = new Map(); h.invite.value = null; h.calls.length = 0; });

describe('/connect/org-membership — the organization must have admitted you', () => {
  it('REFUSES the member’s own delegation alone, and writes nothing', async () => {
    const r = await join();
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code?: string }).code).toBe('not_admitted');
    wroteNothing();
  });

  it('refuses a member-access grant the organization did not sign (or one for someone else)', async () => {
    expect((await join({ memberAccessDelegation: { delegator: ORG, delegate: PERSON, signature: '0xforged' } })).status).toBe(403);
    expect((await join({ memberAccessDelegation: { delegator: ORG, delegate: '0x1111111111111111111111111111111111111111', signature: 'real' } })).status).toBe(403);
    wroteNothing();
  });

  it('refuses a self-written steward link whose wire does not verify', async () => {
    store.set(`related:${PERSON}:${ORG}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: { delegator: ORG, delegate: PERSON, signature: '0xforged' } }));
    expect((await join()).status).toBe(403);
    expect(store.has(`delegated-idx:${ORG}`)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it('records with the organization’s grant (posted by an email redeem) and hands it to the org’s object', async () => {
    const mad = { delegator: ORG, delegate: PERSON, signature: 'real' };
    const r = await join({ memberAccessDelegation: mad });
    expect(r.status).toBe(200);
    expect(JSON.parse(store.get(`delegated-idx:${ORG}`)!)).toHaveLength(1);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ op: 'org.recordMembership', payload: { memberAccess: mad } });
  });

  it('records with the grant on the organization’s invitation record (an in-app invitation)', async () => {
    h.invite.value = { delegation: { delegator: ORG, delegate: PERSON, signature: 'real' }, status: 'pending' };
    expect((await join()).status).toBe(200);
    // …but not from a withdrawn one.
    store = new Map(); h.calls.length = 0;
    h.invite.value = { delegation: { delegator: ORG, delegate: PERSON, signature: 'real' }, status: 'removed' };
    expect((await join()).status).toBe(403);
  });

  it('records a steward (the creator as first member) on their verified stewardship, and hands that over', async () => {
    const stewardship = { delegator: ORG, delegate: PERSON, signature: 'real-stewardship' };
    store.set(`related:${PERSON}:${ORG}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: stewardship }));
    const r = await join();
    expect(r.status).toBe(200);
    expect(h.calls[0]).toMatchObject({ op: 'org.recordMembership', payload: { stewardship } });
  });
});
