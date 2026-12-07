import { describe, it, expect, vi, beforeEach } from 'vitest';

const PERSON = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const ORG = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const DELEGATE = '0x89d1000000000000000000000000000000000000';
const ISS = 'https://home.test';

vi.mock('../_lib/server-broker', () => ({
  getServer: async () => ({ signer: {} }),
  resolveOrigin: () => ISS,
  json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
}));
vi.mock('../_lib/verify-delegation', () => ({ verifyDelegation: async () => ({ ok: true, digest: '0xdigest' }) }));
vi.mock('../_lib/session-ttl', () => ({ idTokenTtl: () => 300 }));
vi.mock('@agenticprimitives/connect', () => ({ mintIdToken: async () => 'id-token', newAuthCode: () => 'code-1' }));
vi.mock('../../src/lib/oidc-clients', () => ({ getClient: (id: string) => id === 'partner-test' ? {
  partnerProgram: { governor: 'governor', workspace: 'workspace', purpose: 'partner' },
} : null }));

import { onRequestPost } from './grant';
import * as partnerRoster from '../_lib/partner-roster';
import { stewardWireFor } from '../connect/channels';
import { submitOrganizationGrant } from '../../src/home/studio-business';
import { assignDefaultArchetype } from '../../src/home/default-archetype';
vi.mock('../../src/home/onboarding', () => ({
  activateVaultIfNeeded: async () => ({ ok: true }),
  activateInteractionsIfNeeded: async () => ({ ok: true }),
}));
vi.mock('../../src/home/default-archetype', () => ({ assignDefaultArchetype: vi.fn() }));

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
  }) as unknown as Parameters<typeof onRequestPost>[0];


const VICTIM = '0x7777777777777777777777777777777777777777';
const post = (org: Record<string, unknown>, clientId = 'gc-engage') => {
  store.set('oidc-grant:g1', JSON.stringify({ client_id: clientId, delegate: DELEGATE, nonce: '', agent_name: '', code_challenge: 'c', redirect_uri: 'https://app.test/cb', delegation_template: 'org-create' }));
  return onRequestPost(ctx(new Request(`${ISS}/oidc/grant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ISS },
    body: JSON.stringify({ grant_id: 'g1', delegation: { delegator: PERSON, delegate: DELEGATE }, org }),
  })));
};

describe('/oidc/grant — the org link belongs to the person who signed', () => {
  beforeEach(() => { store = new Map(); });

  it('REFUSES an org link for anyone but the delegation’s delegator, and leaves theirs untouched', async () => {
    const theirs = JSON.stringify({ orgAgent: ORG, orgName: 'their.org', stewardshipDelegation: { delegator: ORG, delegate: VICTIM, signature: '0xreal' } });
    store.set(`related:${VICTIM}:${ORG}`, theirs);
    const r = await post({ orgAgent: ORG, orgName: 'their.org', person: VICTIM, stewardshipDelegation: { junk: true } });
    expect(r.status).toBe(403);
    expect(store.get(`related:${VICTIM}:${ORG}`)).toBe(theirs);
    expect(store.has('oidc:code-1')).toBe(false);
  });

  // gcid #37: the org payload is the ceremony page's say-so, and a workspace member's site grant has the stewardship shape.
  it('keeps no stewardship grant on a member link, or for a person the server saw join as a member', async () => {
    const SITE = { delegator: ORG, delegate: PERSON, signature: '0xsite' };
    store.set(`related:${PERSON}:${ORG}`, JSON.stringify({ orgAgent: ORG, relationship: 'member', siteDelegation: SITE }));
    expect((await post({ orgAgent: ORG, person: PERSON, stewardshipDelegation: SITE })).status).toBe(200);
    expect(JSON.parse(store.get(`related:${PERSON}:${ORG}`)!).stewardshipDelegation).toBeNull();

    store.set(`related:${PERSON}:${ORG}`, JSON.stringify({ orgAgent: ORG }));
    store.set(`member-mark:${PERSON}:${ORG}`, JSON.stringify({ via: 'workspace-invite:claim' }));
    expect((await post({ orgAgent: ORG, person: PERSON, stewardshipDelegation: SITE })).status).toBe(200);
    expect(JSON.parse(store.get(`related:${PERSON}:${ORG}`)!).stewardshipDelegation).toBeNull();
  });

  it('records the personally stewarded organization under the program only after an invited person approves', async () => {
    const membership = vi.spyOn(partnerRoster, 'programMember').mockResolvedValue(false);
    const record = vi.spyOn(partnerRoster, 'recordPartner').mockResolvedValue(true);
    try {
      const org = { orgAgent: ORG, orgName: 'cedar.org', orgProfile: { displayName: 'Cedar Support' },
        person: PERSON, parent: PERSON.toUpperCase(), purpose: 'partner' };
      expect((await post(org, 'partner-test')).status).toBe(403);
      expect(record).not.toHaveBeenCalled();
      membership.mockResolvedValue(true);
      expect((await post(org, 'partner-test')).status).toBe(200);
      expect(record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ governor: 'governor' }),
        PERSON, ORG, 'Cedar Support', 'cedar.org', '');
      record.mockResolvedValue(false);
      expect((await post(org, 'partner-test')).status).toBe(403);
    } finally {
      membership.mockRestore();
      record.mockRestore();
    }
  });

  it('stores a creator’s stewardship grant as before', async () => {
    const GRANT = { delegator: ORG, delegate: PERSON, signature: '0x03' };
    expect((await post({ orgAgent: ORG, person: PERSON, stewardshipDelegation: GRANT })).status).toBe(200);
    expect(JSON.parse(store.get(`related:${PERSON}:${ORG}`)!).stewardshipDelegation).toEqual(GRANT);
  });

  it('writes the link for the delegator, whatever the case of the address', async () => {
    const r = await post({ orgAgent: ORG, orgName: 'mine.org', person: PERSON.toUpperCase().replace('0X', '0x') });
    expect(r.status).toBe(200);
    expect(JSON.parse(store.get(`related:${PERSON}:${ORG}`)!)).toMatchObject({ orgAgent: ORG, orgName: 'mine.org' });
  });
});

describe('Studio installs the playbook under the recorded stewardship', () => {
  const enroll = { aud: 'wanderwell-studio', template: 'org-create', orgBase: 'studio' };
  const proof = { delegator: ORG, delegate: PERSON, signature: '0x03' };
  const organization = { orgAgent: ORG, orgName: 'studio.org', person: PERSON, stewardshipDelegation: proof };

  beforeEach(() => {
    store = new Map();
    vi.mocked(assignDefaultArchetype).mockReset().mockImplementation(async (org) => {
      const wire = await stewardWireFor(ctx(new Request(ISS)).env, PERSON, org);
      return wire ? { ok: true } : { ok: false, reason: 'missing stewardship' };
    });
  });

  async function submit() {
    const response = await post(organization, enroll.aud);
    expect(response.status).toBe(200);
    return (await response.json()).code as string;
  }

  it.each([undefined, ORG] as const)('makes the wire available for a fresh or recovered business before returning the code (%s)', async (existingOrg) => {
    const request = existingOrg ? { ...enroll, purpose: 'wanderwell-studio-recovery' } : enroll;
    expect(await submitOrganizationGrant(request, existingOrg, organization, 'wallet', { token: 'home-session' }, submit)).toBe('code-1');
    expect(assignDefaultArchetype).toHaveBeenCalledWith(ORG, 'org', 'home-session');
  });

  it('withholds the callback when the person has a member link and no stewardship', async () => {
    store.set(`related:${PERSON}:${ORG}`, JSON.stringify({ relationship: 'member' }));
    await expect(submitOrganizationGrant(enroll, undefined, organization, 'wallet', { token: 'home-session' }, submit)).rejects.toThrow('missing stewardship');
  });

  it('does not attempt assignment after a failed grant submission', async () => {
    await expect(submitOrganizationGrant(enroll, undefined, organization, 'wallet', { token: 'home-session' }, async () => { throw Error('grant refused'); })).rejects.toThrow('grant refused');
    expect(assignDefaultArchetype).not.toHaveBeenCalled();
  });
});
