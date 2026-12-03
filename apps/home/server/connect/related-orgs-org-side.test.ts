/**
 * `POST /connect/related-orgs` — the ORGANIZATION's side (gcid #60).
 *
 * This route writes the caller's OWN link, so everything on that link is the caller's say-so. Four writes it makes are
 * keyed by the ORGANIZATION and shown to other people, and they used to be gated on that say-so alone:
 *   (a) a member row in `delegated-idx:<org>` (the roster a steward is served);
 *   (b) `org-teams:<org>`, `org-workspace:<org>`, `org-localname:<org>` (teams, workspace row, private name).
 *
 * WHAT THESE PIN:
 *   • each of the three (b) writes is refused unless the caller's stewardship verifies on chain, and an existing
 *     record is neither replaced nor dropped by someone it does not verify for;
 *   • a member row is written only when the organization signed a grant to that person;
 *   • the two flows that must keep working: the portal posting the private name right after it creates an
 *     organization, and an invited member's join posting their member link (RecognizedEnroll `workspace-join`).
 *
 * The session verifier is stubbed (the token's `sub` is whoever the test says). The chain is stubbed the way
 * org-membership-admitted.test.ts stubs it: a wire verifies only when its signature is the word that stands for
 * "the organization signed this and it is unrevoked". Everything else, the KV rows and the handler, is the real code.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const CREATOR = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const STRANGER = '0x1111111111111111111111111111111111111111';
const MEMBER = '0x2222222222222222222222222222222222222222';
const ORG = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const WORKSPACE = '0x3333333333333333333333333333333333333333';
const TEAM = '0x4444444444444444444444444444444444444444';
const h = vi.hoisted(() => ({ who: '', chainDown: false }));

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ jwks: { keys: [] } }),
  resolveOrigin: () => 'https://home.test',
  ownIssuer: () => 'https://home.test',
}));
vi.mock('@agenticprimitives/connect', () => ({
  importJwks: async () => [],
  verifyAgentSession: async () => ({ ok: true, session: { sub: `eip155:1:${h.who}`, principal: { kind: 'email' } } }),
}));
// The person's vault doc is not part of this: the link write mirrors into it best-effort.
vi.mock('../lib/relationships-doc', () => ({ mergeRelationshipEntry: async () => ({ ok: true }), readRelationshipsDoc: async () => null }));
type Wire = { delegator?: string; delegate?: string; signature?: string } | null | undefined;
vi.mock('../_lib/verify-stewardship', () => ({
  verifyStewardship: async (_e: unknown, org: string, person: string, w: Wire) => {
    if (h.chainDown) throw new Error('rpc unreachable');
    return !!w && w.signature === 'real-stewardship' && w.delegator === org && w.delegate === person;
  },
  verifyOrgGrantToMember: async (_e: unknown, org: string, member: string, w: Wire) => {
    if (h.chainDown) throw new Error('rpc unreachable');
    return !!w && w.signature === 'real' && w.delegator === org && w.delegate === member;
  },
}));

import { onRequestPost } from './related-orgs';

let store: Map<string, string>;
const env = {
  AUTH_CODES: {
    async get(k: string) { return store.get(k) ?? null; },
    async put(k: string, v: string) { store.set(k, v); },
    async delete(k: string) { store.delete(k); },
  },
};
/** POST as `who` (their Home session), about their own link to `orgAgent`. */
const post = (who: string, body: Record<string, unknown>, orgAgent = ORG) => {
  h.who = who;
  return onRequestPost({
    request: new Request('https://home.test/connect/related-orgs', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer t' }, body: JSON.stringify({ person: who, orgAgent, ...body }) }),
    env,
  } as never);
};
const read = <T,>(key: string): T | null => (store.has(key) ? (JSON.parse(store.get(key)!) as T) : null);

const stewardship = (person: string, signature = 'real-stewardship') => ({ delegator: ORG, delegate: person, signature, caveats: [] });
/** The creator's link as the org-create ceremony leaves it: steward, with the grant the new organization signed. */
const linkCreator = () => post(CREATOR, { orgName: '', kind: 'org', relationship: 'steward', stewardshipDelegation: stewardship(CREATOR) });
/** What a stranger can do to their own link through this same route: say "steward" and attach a wire nobody signed. */
const linkStrangerAsSteward = () => post(STRANGER, { orgName: 'not mine', kind: 'org', relationship: 'steward', stewardshipDelegation: stewardship(STRANGER, '0xforged') });

const TEAMS_KEY = `org-teams:${ORG}`, WS_KEY = `org-workspace:${ORG}`, NAME_KEY = `org-localname:${ORG}`, ROSTER_KEY = `delegated-idx:${ORG}`;
/** The organization's records as its real steward left them. */
const seedOrgRecords = () => {
  store.set(TEAMS_KEY, JSON.stringify({ governor: ORG, teams: { [TEAM]: { teamName: 'Youth', grant: { real: true }, createdAt: 1 } } }));
  store.set(WS_KEY, JSON.stringify({ workspace: WORKSPACE, workspaceName: 'Grace workspace', governor: ORG, grant: { real: true }, createdAt: 1 }));
  store.set(NAME_KEY, JSON.stringify({ name: 'Grace Church', isLocal: true, at: 1 }));
};
const orgRecords = () => ({ teams: store.get(TEAMS_KEY), workspace: store.get(WS_KEY), name: store.get(NAME_KEY) });

/** The three organization-keyed writes, each as an attack would send it (replace or drop what is there). */
const WRITES: Array<{ what: string; key: string; body: Record<string, unknown> }> = [
  { what: 'org-teams (replace a team)', key: TEAMS_KEY, body: { governedTeam: { team: TEAM, teamName: 'Hijacked', grant: { forged: true } } } },
  { what: 'org-teams (drop a team)', key: TEAMS_KEY, body: { governedTeam: { team: TEAM, grant: null } } },
  { what: 'org-workspace', key: WS_KEY, body: { governedWorkspace: { workspace: STRANGER, workspaceName: 'Fake workspace', grant: { forged: true } } } },
  { what: 'org-localname', key: NAME_KEY, body: { orgLocalName: { name: 'Renamed by a stranger' } } },
];

beforeEach(() => { store = new Map(); h.who = ''; h.chainDown = false; });

describe('(b) teams, workspace and private name need VERIFIED stewardship', () => {
  for (const w of WRITES) {
    it(`${w.what}: refused for a signed-in person with no link to the organization`, async () => {
      seedOrgRecords();
      const before = orgRecords();
      const r = await post(STRANGER, w.body);
      expect(r.status).toBe(403);
      expect(((await r.json()) as { code?: string }).code).toBe('not_steward');
      expect(orgRecords()).toEqual(before);
    });

    it(`${w.what}: refused for a person whose OWN link says steward but whose grant the organization never signed`, async () => {
      seedOrgRecords();
      expect((await linkStrangerAsSteward()).status).toBe(200); // their own link: theirs to write
      const before = orgRecords();
      const r = await post(STRANGER, w.body);
      expect(r.status).toBe(403);
      expect(orgRecords()).toEqual(before);
    });

    it(`${w.what}: refused for a member, even one holding a grant the organization signed`, async () => {
      seedOrgRecords();
      // A member's link never carries stewardship (gcid #37), and the server remembers they joined as a member.
      expect((await post(MEMBER, { relationship: 'member', siteDelegation: { delegator: ORG, delegate: MEMBER, signature: 'real', caveats: [] } })).status).toBe(200);
      const before = orgRecords();
      expect((await post(MEMBER, w.body)).status).toBe(403);
      // …and re-filing themselves as a steward with a stewardship-shaped wire does not wash that off.
      store.set(`related:${MEMBER}:${ORG}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: stewardship(MEMBER) }));
      expect((await post(MEMBER, w.body)).status).toBe(403);
      expect(orgRecords()).toEqual(before);
    });

    it(`${w.what}: refused when the chain cannot be read, even for the real steward`, async () => {
      expect((await linkCreator()).status).toBe(200);
      seedOrgRecords();
      const before = orgRecords();
      h.chainDown = true;
      expect((await post(CREATOR, w.body)).status).toBe(403);
      expect(orgRecords()).toEqual(before);
    });

    it(`${w.what}: allowed for the steward whose grant verifies`, async () => {
      expect((await linkCreator()).status).toBe(200);
      seedOrgRecords();
      const before = store.get(w.key);
      const r = await post(CREATOR, w.body);
      expect(r.status).toBe(200);
      expect(store.get(w.key)).not.toEqual(before);
    });
  }

  it('a steward whose grant was revoked is refused from then on', async () => {
    expect((await linkCreator()).status).toBe(200);
    expect((await post(CREATOR, { orgLocalName: { name: 'Grace Church' } })).status).toBe(200);
    // Revoked on chain: the same wire no longer verifies.
    store.set(`related:${CREATOR}:${ORG}`, JSON.stringify({ relationship: 'steward', stewardshipDelegation: stewardship(CREATOR, 'revoked') }));
    expect((await post(CREATOR, { orgLocalName: { name: 'Changed after revoke' } })).status).toBe(403);
    expect(read<{ name: string }>(NAME_KEY)!.name).toBe('Grace Church');
  });
});

describe('(a) a member row reaches the organization’s list only with the organization’s side', () => {
  const ownDelegation = (who: string) => ({ delegator: who, delegate: ORG, signature: '0xmine', caveats: [] });
  const orgGrant = (who: string, signature = 'real') => ({ delegator: ORG, delegate: who, signature, caveats: [] });

  it('a stranger’s own member → org delegation writes their link and NO roster row', async () => {
    const r = await post(STRANGER, { relationship: 'member', displayName: 'Mallory', membershipDelegation: ownDelegation(STRANGER) });
    expect(r.status).toBe(200);
    expect(read<{ relationship: string }>(`related:${STRANGER}:${ORG}`)!.relationship).toBe('member');
    expect(store.has(ROSTER_KEY)).toBe(false);
  });

  it('a grant the organization did not sign, or signed to someone else, writes no row', async () => {
    expect((await post(STRANGER, { relationship: 'member', membershipDelegation: orgGrant(STRANGER, '0xforged') })).status).toBe(200);
    expect(store.has(ROSTER_KEY)).toBe(false);
    expect((await post(STRANGER, { relationship: 'member', membershipDelegation: ownDelegation(STRANGER), siteDelegation: orgGrant(MEMBER) })).status).toBe(200);
    expect(store.has(ROSTER_KEY)).toBe(false);
  });

  it('a real member’s existing row is left alone by a stranger', async () => {
    store.set(ROSTER_KEY, JSON.stringify([{ orgAgent: MEMBER, orgName: 'Real Member', displayName: 'Real Member', delegation: { real: true } }]));
    await post(STRANGER, { relationship: 'member', displayName: 'Mallory', membershipDelegation: ownDelegation(STRANGER) });
    expect(read<unknown[]>(ROSTER_KEY)).toEqual([{ orgAgent: MEMBER, orgName: 'Real Member', displayName: 'Real Member', delegation: { real: true } }]);
  });

  it('writes no row when the chain cannot be read', async () => {
    h.chainDown = true;
    expect((await post(MEMBER, { relationship: 'member', membershipDelegation: orgGrant(MEMBER) })).status).toBe(200);
    expect(store.has(ROSTER_KEY)).toBe(false);
  });

  it('writes the row when the organization signed a grant to this person', async () => {
    const r = await post(MEMBER, { relationship: 'member', displayName: 'Ruth', membershipDelegation: orgGrant(MEMBER) });
    expect(r.status).toBe(200);
    expect(read<Array<{ orgAgent: string; displayName?: string }>>(ROSTER_KEY)).toMatchObject([{ orgAgent: MEMBER, displayName: 'Ruth' }]);
  });

  it('writes the row when the organization’s member-access grant is already on the link (an earlier /connect/org-membership join)', async () => {
    store.set(`related:${MEMBER}:${ORG}`, JSON.stringify({ orgAgent: ORG, relationship: 'member', memberAccessDelegation: orgGrant(MEMBER) }));
    const r = await post(MEMBER, { relationship: 'member', displayName: 'Ruth', membershipDelegation: ownDelegation(MEMBER) });
    expect(r.status).toBe(200);
    expect(read<Array<{ orgAgent: string }>>(ROSTER_KEY)).toMatchObject([{ orgAgent: MEMBER }]);
  });
});

describe('the two flows that must keep working', () => {
  it('the portal posts the private name right after an organization is created: the creator is its steward', async () => {
    // createManagedAgent writes the creator's link with the grant the new organization signed…
    expect((await linkCreator()).status).toBe(200);
    // …then ManagedAgents.tsx posts the name the person typed ("Create, name it later").
    const r = await post(CREATOR, { orgLocalName: { name: 'Grace Church' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, orgLocalName: 'Grace Church' });
    expect(read<{ name: string; isLocal: boolean }>(NAME_KEY)).toMatchObject({ name: 'Grace Church', isLocal: true });
  });

  it('an invited member’s join posts their member link (RecognizedEnroll workspace-join), and it is stored as a member’s', async () => {
    // recordOrgMembership wrote the person's link to the governing organization first; the workspace link hangs under it.
    store.set(`related-idx:${MEMBER}`, JSON.stringify([ORG]));
    const site = { delegator: WORKSPACE, delegate: MEMBER, signature: 'real', caveats: [] };
    const membership = { delegator: WORKSPACE, delegate: MEMBER, signature: 'real', caveats: [] };
    const r = await post(MEMBER, {
      orgName: 'Grace workspace', purpose: 'field-workspace', requestedBy: 'gather-app', kind: 'workspace', parent: ORG,
      relationship: 'member', siteDelegation: site, membershipDelegation: membership, governor: ORG,
    }, WORKSPACE);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
    expect(read<Record<string, unknown>>(`related:${MEMBER}:${WORKSPACE}`)).toMatchObject({
      relationship: 'member', kind: 'workspace', parent: ORG, governor: ORG, siteDelegation: site, membershipDelegation: membership, stewardshipDelegation: null,
    });
    expect(read<string[]>(`related-idx:${MEMBER}`)).toEqual([ORG, WORKSPACE]);
    // A governed workspace has no roster of its own: the membership is the organization's, written by /connect/org-membership.
    expect(store.has(`delegated-idx:${WORKSPACE}`)).toBe(false);
    expect(store.has(ROSTER_KEY)).toBe(false);
  });
});
