// Spec 448 §0 — the Home's organization data goes THROUGH THE ORGANIZATION'S OWN AGENT. First-party web no longer posts
// `{delegation, requester}` to `/mcp/*` (audit CR-3): it posts its Home session and the wire that says who the person is
// to the agent, to the agent's object, which verifies both (runtime test: steward-access-through-org-agent.test.ts).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => undefined, csrfHeaders: () => ({}) }));
vi.mock('./sso-cookie', () => ({ readSsoCookie: () => ({ token: 'home-session' }) }));
vi.mock('../context/session', () => ({ SESSION_KEY: 'agenticprimitives:home:session' }));
vi.mock('../home/onboarding', () => ({ signHashFor: async () => async () => `0x${'ab'.repeat(65)}` }));

const { vaultReadWithDelegation, vaultWriteWithDelegation, vaultListWithDelegation } = await import('./vault-client');
const ent = await import('./entitlements-admin');

const ORG = '0x2222222222222222222222222222222222222222';
const PERSON = '0x3333333333333333333333333333333333333333';
const wire = (delegator = ORG, delegate = PERSON) => ({ delegator, delegate, authority: `0x${'ff'.repeat(32)}`, caveats: [], salt: '1', signature: '0x03' }) as never;

let calls: Array<{ url: string; body: Record<string, unknown> }>;
beforeEach(() => {
  calls = [];
  vi.unstubAllGlobals();
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { v: 1 }, records: [], entitlements: [], id: 'urn:ap:entitlement:1' }) } as Response;
  });
});

describe('organization records go through the organization\'s own agent (spec 448 §0)', () => {
  it('read, write and list post the session and the wire to the agent\'s object, never to the vault tool routes', async () => {
    await vaultReadWithDelegation(wire(), 'org.profile');
    await vaultWriteWithDelegation(wire(), 'org.profile', { v: 1 });
    await vaultListWithDelegation(wire());
    expect(calls.map((c) => c.url)).toEqual([
      `/a2a/interactions/${ORG}/steward.record.get`, `/a2a/interactions/${ORG}/steward.record.put`, `/a2a/interactions/${ORG}/steward.record.list`,
    ]);
    for (const c of calls) {
      expect(c.body.session).toBe('home-session');
      expect(c.body.stewardship).toMatchObject({ delegator: ORG, delegate: PERSON });
      expect(c.body).not.toHaveProperty('requester');
      expect(c.body).not.toHaveProperty('delegation');
    }
  });

  it('the person\'s own record carries no wire at all (the agent is the person)', async () => {
    await vaultReadWithDelegation(wire(PERSON, PERSON), 'impact-relationships');
    expect(calls[0]!.url).toBe(`/a2a/interactions/${PERSON}/steward.record.get`);
    expect(calls[0]!.body).not.toHaveProperty('stewardship');
  });

  it('entitlements administration and the member read go to the agents\' objects', async () => {
    const auth = { stewardship: wire(), requester: PERSON as never };
    await ent.listOrgEntitlements(auth);
    await ent.issueOrgEntitlement(auth, { member: '0x4444444444444444444444444444444444444444' as never, recordType: 'impact-profile' });
    await ent.revokeOrgEntitlement(auth, 'urn:ap:entitlement:1');
    await ent.addToAllianceGroup(auth, ORG as never, '0x4444444444444444444444444444444444444444' as never);
    await ent.readOrgAsMember({ member: '0x5555555555555555555555555555555555555555' as never, person: PERSON as never, via: 'passkey', owner: ORG as never, recordType: 'impact-profile' });
    expect(calls.map((c) => c.url.replace(/0x[0-9a-f]{40}/, '<agent>'))).toEqual([
      '/a2a/interactions/<agent>/steward.entitlement.list', '/a2a/interactions/<agent>/steward.entitlement.issue',
      '/a2a/interactions/<agent>/steward.entitlement.revoke', '/a2a/interactions/<agent>/steward.entitlement.group',
      '/a2a/interactions/<agent>/steward.entitled.get',
    ]);
    expect(calls[4]!.url).toContain('0x5555555555555555555555555555555555555555');
    expect(calls[4]!.body.stewardship).toMatchObject({ delegator: '0x5555555555555555555555555555555555555555', delegate: PERSON });
  });
});

describe('no first-party Home source posts a bare delegation to /mcp (audit CR-3)', () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(n) && !/\.test\.ts$/.test(n)) files.push(p); } };
  walk(new URL('..', import.meta.url).pathname);
  it('no fetch to /a2a/mcp/vault, /a2a/mcp/entitlement or /a2a/mcp/entitled remains in src/', () => {
    const hits = files.filter((f) => /\/a2a\/mcp\/(vault|entitlement|entitled)|`\$\{A2A\}\/mcp\//.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});
