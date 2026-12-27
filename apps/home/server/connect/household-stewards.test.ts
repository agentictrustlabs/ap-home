/**
 * `/connect/household-stewards` — the roster a steward or member reads, and the steward invitation's three writes.
 * The bearer verifier is stubbed (the test names the person and whether it is a Home session); the chain check is a
 * seam; everything else — the KV rows and the handlers — is the real code.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ORG = '0x' + '1'.repeat(40), A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40);
let caller = { person: A, via: 'session' as 'session' | 'app' };
vi.mock('../_lib/person-bearer', () => ({ personFromBearer: async () => ({ ...caller, token: 't' }) }));
vi.mock('../_lib/verify-stewardship', () => ({ verifyStewardship: async () => false }));
vi.mock('../lib/relationships-doc', () => ({ mergeRelationshipEntry: async () => ({ ok: true }), readRelationshipsDoc: async () => null }));

import { handleGet, handlePost } from './household-stewards';

const wire = (to: string) => ({ delegator: ORG, delegate: to, signature: '0x' + to.slice(2, 6), caveats: [] });
let store: Map<string, string>;
let revoked: Set<string>;
const verify = async (org: string, person: string, w: unknown) => org === ORG && (w as { delegate?: string })?.delegate === person && !revoked.has(person);
const merged: unknown[] = [];
// a member-access grant verifies when the household signed it to that person (the test's stand-in for the ERC-1271 read)
const verifyMember = async (g: { delegator?: string; delegate?: string; signature?: string }) => g?.delegator === ORG && !!g?.signature && !revoked.has(String(g.delegate));
// the person's own record as the fixed runtime keeps it: a steward merge's grant leads (relationship-wires.ts)
let docOf: (person: string) => unknown = () => null;
const deps = { verify, verifyMember, now: () => 100, merge: async (_e: unknown, _p: string, _t: string, entry: unknown) => { merged.push(entry); return { ok: true as const }; }, readDoc: (async (_e: unknown, person: string) => docOf(person)) as never };
const env = () => ({ AUTH_CODES: { async get(k: string) { return store.get(k) ?? null; }, async put(k: string, v: string) { store.set(k, v); }, async delete(k: string) { store.delete(k); } } }) as never;
const get = async () => { const r = await handleGet({ request: new Request(`https://home.test/connect/household-stewards?org=${ORG}`, { headers: { authorization: 'Bearer t' } }), env: env() }, deps); return { status: r.status, body: await r.json() as Record<string, any> }; };
const post = async (body: unknown) => { const r = await handlePost({ request: new Request('https://home.test/connect/household-stewards', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }), env: env() }, deps); return { status: r.status, body: await r.json() as Record<string, any> }; };
const as = (person: string, via: 'session' | 'app' = 'session') => { caller = { person, via }; };

beforeEach(() => {
  revoked = new Set(); merged.length = 0; docOf = () => null;
  store = new Map([
    [`related:${A}:${ORG}`, JSON.stringify({ orgAgent: ORG, orgName: 'Pedersen household', kind: 'household', relationship: 'steward', stewardshipDelegation: wire(A) })],
    [`related:${B}:${ORG}`, JSON.stringify({ orgAgent: ORG, orgName: 'Pedersen household', kind: 'household', relationship: 'member', memberAccessDelegation: wire(B), requestedBy: 'family-field-join' })],
    [`delegated-idx:${ORG}`, JSON.stringify([{ orgAgent: B, orgName: 'Barbara' }])],
  ]);
});

describe('GET the roster', () => {
  it('a steward reads it; the founder is recorded on it as a verified steward; a member is listed as a member', async () => {
    as(A, 'app');
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.you).toBe('steward');
    expect(body.people).toEqual([{ agent: A, relationship: 'steward', verified: true, via: 'stewardship-wire', since: 100 }, { agent: B, relationship: 'member', verified: false, via: 'membership' }]);
  });
  it('a member reads it too; a stranger is refused; an invitee sees only their own invitation', async () => {
    as(B, 'app');
    expect((await get()).body.you).toBe('member');
    as(C, 'app');
    expect(await get()).toMatchObject({ status: 403, body: { code: 'not_in_household' } });
    as(A); await post({ action: 'invite', org: ORG, invitee: C, label: 'Cara', delegation: wire(C) });
    as(C, 'app');
    const { body } = await get();
    expect(body.you).toBe('invited');
    expect(body.invitations).toEqual([expect.objectContaining({ invitee: C, state: 'pending' })]);
    expect(body.invitations[0]).not.toHaveProperty('delegation');
  });
});

describe('the steward invitation', () => {
  it('an app cannot invite or accept: a Home session is required', async () => {
    as(A, 'app');
    expect(await post({ action: 'invite', org: ORG, invitee: B, delegation: wire(B) })).toMatchObject({ status: 403, body: { code: 'session_required' } });
  });
  it('invite → accept makes the member a steward: link, roster, and the person’s relationships doc', async () => {
    as(A);
    expect((await post({ action: 'invite', org: ORG, invitee: B, label: 'Barbara', delegation: wire(B) })).body.invitation).toMatchObject({ state: 'pending', invitedBy: A });
    as(B);
    expect(await post({ action: 'accept', org: ORG })).toMatchObject({ status: 200, body: { relationship: 'steward' } });
    const link = JSON.parse(store.get(`related:${B}:${ORG}`)!);
    expect(link).toMatchObject({ relationship: 'steward', stewardshipDelegation: wire(B), kind: 'household', requestedBy: 'family-field-join' });
    expect(merged).toEqual([expect.objectContaining({ org: ORG, relationship: 'steward', delegations: [wire(B)] })]);
    as(A, 'app');
    const { body } = await get();
    expect(body.people.filter((p: { relationship: string }) => p.relationship === 'steward').map((p: { agent: string }) => p.agent)).toEqual([A, B]);
    expect(body.invitations).toEqual([expect.objectContaining({ invitee: B, state: 'accepted', acceptedAt: 100 })]);
    // inviting an existing steward again is refused; cancelling an accepted one needs the grant revoked
    as(A);
    expect((await post({ action: 'invite', org: ORG, invitee: B, delegation: wire(B) })).body.code).toBe('already_steward');
    expect((await post({ action: 'cancel', org: ORG, invitee: B })).body.code).toBe('revoke_required');
  });
  it('a member cannot invite; a grant to someone else is refused; a lapsed grant cannot be accepted', async () => {
    as(B);
    expect((await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(C) })).body.code).toBe('not_a_steward');
    as(A);
    expect((await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(B) })).body.code).toBe('not_a_stewardship_grant');
    await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(C) });
    revoked.add(C);
    as(C);
    expect((await post({ action: 'accept', org: ORG })).body.code).toBe('invitation_lapsed');
  });
  it('a revoked steward reads as lapsed, not a steward', async () => {
    as(A); await post({ action: 'invite', org: ORG, invitee: B, delegation: wire(B) });
    as(B); await post({ action: 'accept', org: ORG });
    revoked.add(B);
    as(A, 'app');
    const { body } = await get();
    expect(body.lapsed).toEqual([B]);
    expect(body.people.find((p: { agent: string }) => p.agent === B)).toMatchObject({ relationship: 'member' });
  });
  it('a pending invitation is cancelled by a steward', async () => {
    as(A); await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(C) });
    expect((await post({ action: 'cancel', org: ORG, invitee: C })).body.invitation.state).toBe('cancelled');
  });
});

describe('membership is the household\'s grant, never the person\'s own note (RUNC-2)', () => {
  beforeEach(() => { store = new Map(); revoked = new Set(); caller = { person: C, via: 'session' }; });
  it('a self-written member link with no household grant reads nothing', async () => {
    store.set(`related:${C}:${ORG}`, JSON.stringify({ orgAgent: ORG, relationship: 'member' }));
    const r = await handleGet({ request: new Request(`https://home.test/connect/household-stewards?org=${ORG}`, { headers: { authorization: 'Bearer t' } }), env: env() }, deps);
    expect(r.status).toBe(403);
  });
  it('self-appending to the household member index reads nothing', async () => {
    store.set(`delegated-idx:${ORG}`, JSON.stringify([{ orgAgent: C, orgName: 'me', delegation: { delegator: C, delegate: ORG, signature: '0x1', caveats: [] } }]));
    const r = await handleGet({ request: new Request(`https://home.test/connect/household-stewards?org=${ORG}`, { headers: { authorization: 'Bearer t' } }), env: env() }, deps);
    expect(r.status).toBe(403);
  });
  it('a grant the person signed themselves is not a member grant', async () => {
    store.set(`related:${C}:${ORG}`, JSON.stringify({ orgAgent: ORG, relationship: 'member', memberAccessDelegation: { delegator: C, delegate: C, signature: '0x1', caveats: [] } }));
    const r = await handleGet({ request: new Request(`https://home.test/connect/household-stewards?org=${ORG}`, { headers: { authorization: 'Bearer t' } }), env: env() }, deps);
    expect(r.status).toBe(403);
  });
  it('the household\'s member-access grant to them reads the roster', async () => {
    store.set(`related:${C}:${ORG}`, JSON.stringify({ orgAgent: ORG, relationship: 'member', memberAccessDelegation: wire(C) }));
    const r = await handleGet({ request: new Request(`https://home.test/connect/household-stewards?org=${ORG}`, { headers: { authorization: 'Bearer t' } }), env: env() }, deps);
    expect(r.status).toBe(200);
  });
});

describe('the accept says what the person\'s OWN record holds (the household agent reads that, not Home\'s link)', () => {
  const memberGrant = { delegator: ORG, delegate: B, signature: '0xmember', caveats: [] };
  const invited = async (householdName?: string) => { as(A); await post({ action: 'invite', org: ORG, invitee: B, label: 'bob.me', ...(householdName ? { householdName } : {}), delegation: wire(B) }); as(B); };
  it('recorded: the link says steward and leads with the household\'s grant', async () => {
    await invited();
    docOf = () => ({ orgs: { [ORG]: { org: ORG, relationship: 'steward', delegations: [wire(B), memberGrant] } } });
    expect((await post({ action: 'accept', org: ORG })).body).toMatchObject({ ok: true, relationship: 'steward', vaultStanding: 'recorded' });
  });
  it('not-recorded: the grant landed behind the member grant (what the demo household\'s second steward hit)', async () => {
    await invited();
    docOf = () => ({ orgs: { [ORG]: { org: ORG, relationship: 'steward', delegations: [memberGrant, wire(B)] } } });
    expect((await post({ action: 'accept', org: ORG })).body.vaultStanding).toBe('not-recorded');
  });
  it('unreadable: the person\'s record could not be read', async () => {
    await invited();
    expect((await post({ action: 'accept', org: ORG })).body.vaultStanding).toBe('unreadable');
  });
  it('accepting again re-merges the grant (the repair for a link recorded before the fix)', async () => {
    await invited();
    await post({ action: 'accept', org: ORG });
    await post({ action: 'accept', org: ORG });
    expect(merged).toHaveLength(2);
    expect(merged[1]).toMatchObject({ relationship: 'steward', delegations: [wire(B)] });
  });
  it('the link takes the household\'s name the app showed, never the invitee\'s label or an address', async () => {
    store.set(`related:${B}:${ORG}`, JSON.stringify({ orgAgent: ORG, orgName: ORG, kind: 'household', relationship: 'member', memberAccessDelegation: wire(B) }));
    await invited('The Meadow family');
    await post({ action: 'accept', org: ORG });
    expect(JSON.parse(store.get(`related:${B}:${ORG}`)!).orgName).toBe('The Meadow family');
    expect(merged[0]).toMatchObject({ orgName: 'The Meadow family' });
  });
  it('an address or an over-long name from the app is not a name', async () => {
    store.set(`related:${B}:${ORG}`, JSON.stringify({ orgAgent: ORG, kind: 'household', relationship: 'member', memberAccessDelegation: wire(B) }));
    await invited(ORG);
    await post({ action: 'accept', org: ORG });
    // the inviting steward's OWN link names it, so that name stands in; the address the app sent never does
    expect(JSON.parse(store.get(`related:${B}:${ORG}`)!).orgName).toBe('Pedersen household');
    expect(merged[0]).toMatchObject({ orgName: 'Pedersen household' });
  });
});

describe('every organization, with no app in between (Home\'s own Stewards panel)', () => {
  const getQ = async (qs: string) => { const r = await handleGet({ request: new Request(`https://home.test/connect/household-stewards?${qs}`, { headers: { authorization: 'Bearer t' } }), env: env() }, deps); return { status: r.status, body: await r.json() as Record<string, any> }; };
  const asOrg = () => store.set(`related:${A}:${ORG}`, JSON.stringify({ orgAgent: ORG, orgName: 'Missio Nexus', kind: 'org', relationship: 'steward', stewardshipDelegation: wire(A) }));

  it('the invitee finds the invitation in their own Home, and their link arrives as what the agent IS', async () => {
    asOrg();
    as(A); expect((await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(C) })).status).toBe(200);
    as(C);
    const mine = await getQ('mine=1');
    expect(mine.body.invitations).toEqual([expect.objectContaining({ org: ORG, invitee: C, kind: 'org', householdName: 'Missio Nexus', state: 'pending' })]);
    expect(mine.body.invitations[0]).not.toHaveProperty('delegation');
    await post({ action: 'accept', org: ORG });
    expect(JSON.parse(store.get(`related:${C}:${ORG}`)!)).toMatchObject({ kind: 'org', orgName: 'Missio Nexus', relationship: 'steward' });
    expect((await getQ('mine=1')).body.invitations).toEqual([]);
  });
  it('an app never reads a person\'s invitations', async () => {
    as(C, 'app');
    expect((await getQ('mine=1')).body.code).toBe('session_required');
  });
  it('a member the server marked is no steward whatever their link says, until they accept an invitation', async () => {
    store.set(`member-mark:${B}:${ORG}`, '{}');
    store.set(`related:${B}:${ORG}`, JSON.stringify({ orgAgent: ORG, kind: 'org', relationship: 'steward', stewardshipDelegation: wire(B), memberAccessDelegation: wire(B) }));
    as(B); expect((await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(C) })).body.code).toBe('not_a_steward');
    as(A); await post({ action: 'invite', org: ORG, invitee: B, delegation: wire(B) });
    as(B); await post({ action: 'accept', org: ORG });
    expect(store.has(`member-mark:${B}:${ORG}`)).toBe(false);
  });
  it('ending: refused while the grant still verifies, refused for yourself, recorded once the chain shows the revoke', async () => {
    as(A); await post({ action: 'invite', org: ORG, invitee: C, delegation: wire(C) });
    as(C); await post({ action: 'accept', org: ORG });
    as(A);
    expect((await getQ(`org=${ORG}&wireOf=${C}`)).body.delegation).toEqual(wire(C));
    expect((await post({ action: 'end', org: ORG, steward: C })).body.code).toBe('still_live');
    expect((await post({ action: 'end', org: ORG, steward: A })).body.code).toBe('self_end');
    revoked.add(C);
    expect(await post({ action: 'end', org: ORG, steward: C })).toMatchObject({ status: 200, body: { ended: C } });
    expect(store.has(`related:${C}:${ORG}`)).toBe(false); // no member grant: the agent leaves their list
    const { body } = await get();
    expect(body.people.map((p: { agent: string }) => p.agent)).not.toContain(C);
    expect(body.lapsed).toEqual([]);
    expect(body.invitations.find((i: { invitee: string }) => i.invitee === C).state).toBe('ended');
    as(C); expect((await post({ action: 'accept', org: ORG })).body.code).toBe('no_invitation');
  });
  it('ending a steward who is also a member leaves them a member; a non-steward ends nobody', async () => {
    as(A); await post({ action: 'invite', org: ORG, invitee: B, delegation: wire(B) });
    as(B); await post({ action: 'accept', org: ORG });
    as(C); expect((await post({ action: 'end', org: ORG, steward: B })).body.code).toBe('not_a_steward');
    expect((await getQ(`org=${ORG}&wireOf=${B}`)).body.code).toBe('not_a_steward');
    // only B's STEWARDSHIP grant is revoked; the member grant still verifies in this test's chain
    const live = deps.verify; (deps as { verify: typeof verify }).verify = async (o, p, w) => p !== B && live(o, p, w);
    try {
      as(A); expect((await post({ action: 'end', org: ORG, steward: B })).status).toBe(200);
    } finally { (deps as { verify: typeof verify }).verify = live; }
    expect(JSON.parse(store.get(`related:${B}:${ORG}`)!)).toMatchObject({ relationship: 'member', stewardshipDelegation: null });
  });
});
