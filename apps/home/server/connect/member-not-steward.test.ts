// gcid #37 — a workspace member can't make themselves a steward with their invitation's site grant.
// Ported from global-church/gcid dd546c96. ap-home has no GCID Admin routes and no co-manager ceremony, so stewardship
// is asserted at the two gates ap-home has: `stewardControl` (invite/remove) and `stewardWireFor` (the DO steward proof).
//
// The site grant (`workspace → member`, siteCaveats) has exactly the stewardship caveat shape, and the mocked
// `verifyStewardship` below accepts any org-signed org→person wire for that reason: it stands for the real check, which
// cannot tell the two apart. What must stop the member is everything around it.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const A = (n: number) => `0x${String(n).padStart(40, '0')}`;
const OPERATOR = A(900), RYAN = A(1), PAUL = A(2), MEMBER = A(3), CREATOR = A(4), NEWORG = A(901);

vi.mock('@agenticprimitives/connect', async (orig) => ({
  ...(await orig<object>()),
  importJwks: async () => [],
  verifyAgentSession: async (token: string) => (token.startsWith('tok:') ? { ok: true, session: { sub: `eip155:28190:${token.slice(4)}`, principal: { kind: 'passkey', id: '0x' + 'ab'.repeat(32) } } } : { ok: false, reason: 'bad' }),
}));
vi.mock('../_lib/server-broker', async (orig) => ({ ...(await orig<object>()), getServer: async () => ({ jwks: {} }), ownIssuer: () => () => true }));
// Stands for the on-chain check: org-signed, delegate = person, not revoked. A site grant passes it, as in production.
vi.mock('../_lib/verify-stewardship', () => ({
  verifyStewardship: async (_e: unknown, org: string, person: string, wire: { delegator?: string; delegate?: string; signature?: string } | undefined) =>
    !!wire?.signature && wire.delegator?.toLowerCase() === org.toLowerCase() && wire.delegate?.toLowerCase() === person.toLowerCase(),
}));
// The person's vault doc (their own, writable by them through relationships.merge).
let vaultDoc: { orgs: Record<string, { relationship: string; delegations?: unknown[]; orgName?: string; kind?: string; updatedAt: string }> } | null = null;
vi.mock('../lib/relationships-doc', () => ({
  readRelationshipsDoc: async () => vaultDoc,
  mergeRelationshipEntry: async () => ({ ok: true }),
}));

// A persona's self link is written only on the session credential's on-chain custody of it (audit CR-5); here the
// creator's credential custodies the persona it chartered.
vi.mock('../_lib/session-custody', () => ({
  currentPasskey: async (_env: unknown, sub: string, digest: string) => digest === '0x' + 'ab'.repeat(32) && ([OPERATOR, RYAN, PAUL, MEMBER, CREATOR, NEWORG, A(950)].some(a => sub === 'eip155:28190:' + a)),
  sessionCustodies: async () => true,
}));
import { onRequestGet as relatedGet, onRequestPost as relatedPost } from './related-orgs';
import { onRequestPost as workspaceInvite } from './workspace-invite';
import { stewardControl } from './org-invite';
import { stewardWireFor } from './channels';

const wire = (org: string, person: string, salt = '1') => ({ delegator: org, delegate: person, authority: '0x', caveats: [], salt, signature: '0x03' });
/** The member's invitation grant: real, org-signed, stewardship-shaped. */
const SITE = wire(OPERATOR, MEMBER, '77');

function kv() {
  const m = new Map<string, string>();
  return {
    m,
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    compareAndSet: async (k: string, expected: string, value: string | null) => {
      if (m.get(k) !== expected) return false;
      if (value === null) m.delete(k); else m.set(k, value);
      return true;
    },
    list: async ({ prefix }: { prefix: string }) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
}
let store: ReturnType<typeof kv>;
let env: never;
const set = (k: string, v: unknown) => store.m.set(k, JSON.stringify(v));
const link = (person: string, org: string) => JSON.parse(store.m.get(`related:${person}:${org}`) ?? 'null');

beforeEach(() => {
  vaultDoc = null;
  store = kv();
  env = { HOME_OPERATOR_ORG: OPERATOR, A2A_CUSTODY_URL: 'https://runtime.test', AUTH_CODES: store } as never;
  // Ryan created the operator workspace (a legacy creator link: no relationship word).
  set(`related:${RYAN}:${OPERATOR}`, { orgAgent: OPERATOR, orgName: 'gcid-operations.workspace', kind: 'workspace', stewardshipDelegation: wire(OPERATOR, RYAN) });
  set(`related-idx:${RYAN}`, [OPERATOR]);
  vi.stubGlobal('fetch', async (url: string) =>
    new Response(JSON.stringify(String(url).endsWith('/directory.masked') ? { ok: true, contacts: {} } : { ok: true, entries: [], requests: [] })));
});

const req = (path: string, token: string, body?: unknown) =>
  new Request(`https://gcid.test${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer tok:${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const post = (person: string, body: Record<string, unknown>) => relatedPost({ request: req('/connect/related-orgs', person, { person, ...body }), env } as never);
const get = (person: string, q = '') => relatedGet({ request: req(`/connect/related-orgs${q}`, person), env } as never);

/** The member joins the operator workspace the way RecognizedEnroll does: claim the stash, then write a member link. */
async function memberJoins(): Promise<void> {
  set(`wsinvite:${OPERATOR}:${MEMBER}`, { workspace: OPERATOR, member: MEMBER, delegation: SITE, membership: null, invitedBy: RYAN });
  const claim = await workspaceInvite({ request: req('/connect/workspace-invite', MEMBER, { workspace: OPERATOR, claim: true }), env } as never);
  expect(claim.status).toBe(200);
  const r = await post(MEMBER, { orgAgent: OPERATOR, orgName: 'gcid-operations.workspace', kind: 'workspace', relationship: 'member', siteDelegation: SITE });
  expect(r.status).toBe(200);
}

/** `person` presents live stewardship of `org` at either gate ap-home has. */
const isSteward = async (person: string, org = OPERATOR) =>
  (await stewardControl(env, req('/x', person), org)) !== null || (await stewardWireFor(env, person.toLowerCase(), org.toLowerCase())) !== null;

describe('a workspace member cannot promote their site grant to stewardship', () => {
  it('POSTing the site grant as stewardshipDelegation on their member link is refused, and every Admin route stays 403', async () => {
    await memberJoins();
    const r = await post(MEMBER, { orgAgent: OPERATOR, stewardshipDelegation: SITE });
    expect(r.status).toBe(403);
    expect(link(MEMBER, OPERATOR).stewardshipDelegation).toBeNull();
    expect(await isSteward(MEMBER)).toBe(false);
  });

  it('asking to be a steward in the same POST changes nothing (member is sticky)', async () => {
    await memberJoins();
    expect((await post(MEMBER, { orgAgent: OPERATOR, relationship: 'steward', stewardshipDelegation: SITE })).status).toBe(403);
    expect(link(MEMBER, OPERATOR).relationship).toBe('member');
  });

  it('deleting the member link and writing a fresh steward one is refused too (the server’s record outlives the link)', async () => {
    await memberJoins();
    expect((await post(MEMBER, { orgAgent: OPERATOR, remove: true })).status).toBe(200);
    expect(link(MEMBER, OPERATOR)).toBeNull();
    expect((await post(MEMBER, { orgAgent: OPERATOR, relationship: 'steward', stewardshipDelegation: SITE })).status).toBe(403);
    expect(await isSteward(MEMBER)).toBe(false);
  });

  it('claiming the invitation alone marks them: a steward link written before any member link is refused', async () => {
    set(`wsinvite:${OPERATOR}:${MEMBER}`, { workspace: OPERATOR, member: MEMBER, delegation: SITE, invitedBy: RYAN });
    expect((await workspaceInvite({ request: req('/connect/workspace-invite', MEMBER, { workspace: OPERATOR, claim: true }), env } as never)).status).toBe(200);
    expect((await post(MEMBER, { orgAgent: OPERATOR, relationship: 'steward', stewardshipDelegation: SITE })).status).toBe(403);
    expect(await isSteward(MEMBER)).toBe(false);
  });

  it('a link already holding the grant (written before this fix) does not make them Admin', async () => {
    // A member link from before 2026-10-02 stored the site grant here; and a remove-and-rewrite done before the fix.
    set(`related:${MEMBER}:${OPERATOR}`, { orgAgent: OPERATOR, relationship: 'member', stewardshipDelegation: SITE });
    expect(await isSteward(MEMBER)).toBe(false);
    set(`related:${MEMBER}:${OPERATOR}`, { orgAgent: OPERATOR, relationship: 'steward', stewardshipDelegation: SITE });
    set(`member-mark:${MEMBER}:${OPERATOR}`, { via: 'workspace-invite:claim' });
    expect(await isSteward(MEMBER)).toBe(false);
  });

  it('the GET reconcile does not copy a wire from their own vault doc into stewardship', async () => {
    await memberJoins();
    await post(MEMBER, { orgAgent: OPERATOR, remove: true });
    vaultDoc = { orgs: { [OPERATOR]: { relationship: 'steward', delegations: [SITE], orgName: 'gcid-operations.workspace', kind: 'workspace', updatedAt: '2026-11-24T00:00:00Z' } } };
    const r = (await (await get(MEMBER)).json()) as { orgs: Array<{ orgAgent: string; stewardshipDelegation: unknown; relationship: string }> };
    const row = r.orgs.find((o) => o.orgAgent.toLowerCase() === OPERATOR)!;
    expect(row.stewardshipDelegation).toBeNull();
    expect(row.relationship).toBe('member');
    expect(link(MEMBER, OPERATOR).stewardshipDelegation ?? null).toBeNull();
    expect(await isSteward(MEMBER)).toBe(false);
  });

  it('the GET never hands a member row a stewardship grant, even one stored before the fix', async () => {
    set(`related:${MEMBER}:${OPERATOR}`, { orgAgent: OPERATOR, orgName: 'gcid-operations.workspace', relationship: 'member', stewardshipDelegation: SITE, requestedBy: 'gather-app' });
    set(`related-idx:${MEMBER}`, [OPERATOR]);
    for (const q of ['', '?client_id=gather-app']) {
      const r = (await (await get(MEMBER, q)).json()) as { orgs: Array<{ orgAgent: string; stewardshipDelegation: unknown }> };
      expect(r.orgs.find((o) => o.orgAgent === OPERATOR)!.stewardshipDelegation).toBeNull();
    }
  });
});

describe('real stewards still pass', () => {
  it('the operator workspace’s creator (a legacy link with no relationship word) is a steward', async () => {
    expect(await isSteward(RYAN)).toBe(true);
    expect(await stewardWireFor(env, RYAN, OPERATOR)).not.toBeNull();
  });

  it('an organization’s creator stores their stewardship grant, and Gather’s related-orgs read returns it', async () => {
    const grant = wire(NEWORG, CREATOR);
    const r = await post(CREATOR, { orgAgent: NEWORG, orgName: 'grace.org', kind: 'org', relationship: 'steward', requestedBy: 'gather-app', stewardshipDelegation: grant });
    expect(r.status).toBe(200);
    expect(link(CREATOR, NEWORG).stewardshipDelegation).toEqual(grant);
    for (const q of ['', '?client_id=gather-app']) {
      const out = (await (await get(CREATOR, q)).json()) as { orgs: Array<{ orgAgent: string; stewardshipDelegation: unknown; relationship: string }> };
      const row = out.orgs.find((o) => o.orgAgent === NEWORG)!;
      expect(row.stewardshipDelegation).toEqual(grant);
      expect(row.relationship).toBe('steward');
    }
    expect(await stewardControl(env, req('/x', CREATOR), NEWORG)).not.toBeNull();
  });

  it('a persona (self) keeps its grant', async () => {
    const PERSONA = A(950);
    expect((await post(CREATOR, { orgAgent: PERSONA, kind: 'person', relationship: 'self', stewardshipDelegation: wire(PERSONA, CREATOR) })).status).toBe(200);
    expect(await stewardControl(env, req('/x', CREATOR), PERSONA)).not.toBeNull();
  });
});
