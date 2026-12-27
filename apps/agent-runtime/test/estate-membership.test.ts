import { describe, expect, it } from 'vitest';
import {
  bitstringStatusEntries, buildStatusListCredential, checkIssuanceProfile, createStatusBitstring, credentialProfileDigests,
  encodeStatusList, isCredentialTypeDefinitionV1, issueVcJwt, setStatusBit, type IssueVcJwtOptions,
} from '@agenticprimitives/verifiable-credentials';
import {
  ESTATE_MEMBERSHIP_LIFETIME_SECONDS, ESTATE_MEMBERSHIP_TYPE, acceptMembership, buildEstateMembership,
  createMembershipVerifier, estateMembershipProfile, exportMembership, memberDid, membershipView,
  type MembershipExpectation, type MembershipRecordV1,
} from '../src/estate-membership';

const START = 1_800_000_000_000;
const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const homeOrigin = 'https://home.example';
const issuerAgent = hex('1');
const issuerDid = 'did:web:home.example:a:' + issuerAgent;
const expected: MembershipExpectation = { homeOrigin, issuerDid, chainId: 22, member: hex('2') };
const lists = { revocationList: homeOrigin + '/status/issue/revocation/0', suspensionList: homeOrigin + '/status/issue/suspension/0' };
const INDEX = 4711;

async function fixture() {
  // Only tests mint a key; production signs in the estate's key vault.
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const facet = { subjectAgent: issuerAgent, keyId: 'issue', suite: 'es256-vc-jose',
    publicKeyJwk: { ...await crypto.subtle.exportKey('jwk', keys.publicKey) }, credentialTypes: ['OpenBadgeCredential', 'BitstringStatusListCredential'] };
  const signing: IssueVcJwtOptions = { facet, signer: { alg: 'ES256',
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)) } };
  const clock = { now: START };
  const iso = (sec: number) => new Date(clock.now + sec * 1000).toISOString();
  const set = new Set<string>();
  const asked: string[] = [];
  let accredited = true;
  const verify = createMembershipVerifier({
    now: () => clock.now, resolveFacet: async () => ({ ok: true, facet }),
    fetchStatusList: async (url) => {
      asked.push(url);
      const purpose = url === lists.revocationList ? 'revocation' : 'suspension';
      const bits = createStatusBitstring();
      if (set.has(purpose)) setStatusBit(bits, INDEX, true);
      return issueVcJwt(buildStatusListCredential({ issuerDid, listId: url, purpose, encodedList: await encodeStatusList(bits), validFrom: iso(-1), validUntil: iso(300) }), signing);
    },
    accredited: async (q) => accredited && q.issuer === issuerAgent && q.typeId === ESTATE_MEMBERSHIP_TYPE,
  });
  const badge = (over: Partial<Parameters<typeof buildEstateMembership>[0]> = {}) => buildEstateMembership({
    homeOrigin, issuerDid, estateName: 'Hope Estate', chainId: 22, member: expected.member,
    id: 'ec1b52fd-a4ab-46d3-b205-95fc4ec8a708', from: Math.floor(START / 1000) - 1,
    credentialStatus: bitstringStatusEntries({ ...lists, index: INDEX }), ...over,
  });
  const issue = async (over: Parameters<typeof badge>[0] = {}, edit: (vc: Record<string, unknown>) => void = () => {}) => {
    const vc = badge(over) as unknown as Record<string, unknown>;
    edit(vc);
    return issueVcJwt(vc, signing);
  };
  return { verify, issue, badge, set, asked, clock, signing, setAccredited: (v: boolean) => { accredited = v; } };
}

describe('the estate membership type', () => {
  it('is a valid Open Badges definition and policy, the same digests for everyone who derives them', () => {
    const a = estateMembershipProfile(homeOrigin), b = estateMembershipProfile(homeOrigin);
    expect(isCredentialTypeDefinitionV1(a.definition)).toBe(true);
    expect(a.definition.id).toBe('urn:ap:EstateMembership');
    expect(a.definition.openBadge?.achievementType).toBe('Membership');
    expect(credentialProfileDigests(a.definition, a.policy)).toEqual(a.pins);
    expect(b.pins).toEqual(a.pins);
    expect(estateMembershipProfile('https://other.example').pins).not.toEqual(a.pins);
    expect(a.policy.suites).toEqual(['vc+jwt']);
    expect(a.policy.maxLifetimeSeconds).toBe(ESTATE_MEMBERSHIP_LIFETIME_SECONDS);
  });
  it('matches the credential format at issuance and rejects the signing facet name as a format', () => {
    const { definition, policy, pins } = estateMembershipProfile(homeOrigin);
    const issuedAt = START / 1000;
    const check = (suite: string) => checkIssuanceProfile(definition, policy, pins, {
      typeId: ESTATE_MEMBERSHIP_TYPE, issuerKind: 'service', subjectKind: 'person', assurance: 'estate-roster',
      evidence: [{ kind: 'custody-session', observedAt: issuedAt - 1 }],
      suite, statusMethod: 'BitstringStatusListEntry', issuedAt, expiresAt: issuedAt + ESTATE_MEMBERSHIP_LIFETIME_SECONDS,
    });
    expect(check('vc+jwt')).toEqual({ decision: 'match' });
    expect(check('es256-vc-jose')).toEqual({ decision: 'deny', reason: 'profile_mismatch' });
  });
  it('refuses an origin that is not the Home’s own https origin', () => {
    for (const bad of ['http://home.example', 'https://home.example/', 'https://home.example:8443', 'https://localhost'])
      expect(() => estateMembershipProfile(bad)).toThrow();
  });
  it('names the member by their agent only, and carries both status entries', async () => {
    const f = await fixture();
    const vc = f.badge();
    expect(vc.type).toEqual(['VerifiableCredential', 'OpenBadgeCredential']);
    expect(vc.credentialSubject.id).toBe(memberDid(22, expected.member));
    expect(vc.credentialSubject.achievement.id).toBe(ESTATE_MEMBERSHIP_TYPE);
    expect(vc.issuer).toEqual({ id: issuerDid, type: ['Profile'], name: 'Hope Estate' });
    expect(vc.credentialStatus.map((s: { statusPurpose: string }) => s.statusPurpose).sort()).toEqual(['revocation', 'suspension']);
    expect(Object.keys(vc.credentialSubject).sort()).toEqual(['achievement', 'id', 'type']);
    expect(JSON.stringify(vc.credentialSubject)).not.toMatch(/@|email|mailbox/i);
  });
  it('is issued by the estate only: an issuer on another host is refused', async () => {
    const f = await fixture();
    expect(() => f.badge({ issuerDid: 'did:web:elsewhere.example:a:' + issuerAgent })).toThrow();
    expect(() => f.badge({ id: 'not-a-uuid' })).toThrow();
  });
});

describe('holding it', () => {
  it('verifies as valid, and rechecks suspension, reinstatement and revocation on every read', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    expect(await f.verify(jwt, expected)).toBe('valid');
    expect(f.asked.sort()).toEqual([lists.revocationList, lists.suspensionList].sort());
    f.set.add('suspension');
    expect(await f.verify(jwt, expected)).toBe('suspended');
    f.set.clear();
    expect(await f.verify(jwt, expected)).toBe('valid');
    f.set.add('revocation');
    expect(await f.verify(jwt, expected)).toBe('revoked');
  });
  it('is somebody else’s, from another issuer, or unaccredited → unknown, never valid', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    expect(await f.verify(jwt, { ...expected, member: hex('9') })).toBe('unknown');
    expect(await f.verify(jwt, { ...expected, chainId: 23 })).toBe('unknown');
    expect(await f.verify(jwt, { ...expected, issuerDid: 'did:web:home.example:a:' + hex('7') })).toBe('unknown');
    expect(await f.verify(jwt, { ...expected, homeOrigin: 'https://other.example' })).toBe('unknown');
    f.setAccredited(false);
    expect(await f.verify(jwt, expected)).toBe('unknown');
  });
  it('refuses a tampered token, another achievement, and status lists that are not the estate’s own', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    const [h, p, s] = jwt.split('.');
    const body = JSON.parse(Buffer.from(p!, 'base64url').toString());
    body.credentialSubject.id = memberDid(22, hex('9'));
    expect(await f.verify([h, Buffer.from(JSON.stringify(body)).toString('base64url'), s].join('.'), { ...expected, member: hex('9') })).toBe('unknown');
    const other = await f.issue({}, (vc) => { (vc.credentialSubject as { achievement: { id: string } }).achievement.id = 'urn:ap:SomethingElse'; });
    expect(await f.verify(other, expected)).toBe('unknown');
    const away = await f.issue({ credentialStatus: bitstringStatusEntries({ revocationList: 'https://evil.example/r', suspensionList: 'https://evil.example/s', index: INDEX }) });
    expect(await f.verify(away, expected)).toBe('unknown');
    expect(await f.verify('not.a.jwt', expected)).toBe('unknown');
  });
  it('expires at the end of its lifetime, and a longer-lived one is not accepted', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    f.clock.now = START + (ESTATE_MEMBERSHIP_LIFETIME_SECONDS + 5) * 1000;
    expect(await f.verify(jwt, expected)).toBe('expired');
    f.clock.now = START;
    const long = await f.issue({}, (vc) => { vc.exp = (vc.nbf as number) + ESTATE_MEMBERSHIP_LIFETIME_SECONDS * 2; vc.validUntil = new Date((vc.exp as number) * 1000).toISOString(); });
    expect(await f.verify(long, expected)).toBe('unknown');
  });
});

describe('the holder’s record', () => {
  it('keeps only a credential that verifies, bumps the revision, and shows standing without the credential', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    const first = await acceptMembership(null, 'hope', jwt, expected, f.verify, START);
    expect(first).toMatchObject({ type: 'ap.home-estate-membership.v1', revision: 0, subject: 'eip155:22:' + expected.member, estate: 'hope', origin: homeOrigin });
    expect(await acceptMembership(first, 'hope', jwt, expected, f.verify, START)).toBeNull();
    const view = await membershipView(first, 'hope', expected, f.verify);
    expect(view).toMatchObject({ held: true, standing: 'valid', issuer: issuerDid });
    expect(JSON.stringify(view)).not.toContain(jwt);
    expect(await membershipView(null, 'hope', expected, f.verify)).toEqual({ held: false });
    const renewed = await acceptMembership(first, 'hope', await f.issue({ id: '0b1b52fd-a4ab-46d3-b205-95fc4ec8a709' }), expected, f.verify, START);
    expect(renewed?.revision).toBe(1);
  });
  it('does not keep a revoked one or one for another person, and refuses another person’s record', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    expect(await acceptMembership(null, 'hope', jwt, { ...expected, member: hex('9') }, f.verify, START)).toBeNull();
    f.set.add('revocation');
    expect(await acceptMembership(null, 'hope', jwt, expected, f.verify, START)).toBeNull();
    f.set.clear();
    const held = (await acceptMembership(null, 'hope', jwt, expected, f.verify, START)) as MembershipRecordV1;
    await expect(acceptMembership({ ...held, subject: 'eip155:22:' + hex('9') }, 'hope', jwt, expected, f.verify, START)).rejects.toThrow();
    expect(await membershipView({ ...held, estate: 'other' }, 'hope', expected, f.verify)).toEqual({ held: false, standing: 'unknown' });
  });
  it('hands the holder the credential and what a verifier needs, only while it is valid', async () => {
    const f = await fixture();
    const jwt = await f.issue();
    const held = await acceptMembership(null, 'hope', jwt, expected, f.verify, START);
    const out = await exportMembership(held, 'hope', expected, f.verify);
    expect(out).toMatchObject({ format: 'vc+jwt', mediaType: 'application/vc+jwt', credential: jwt });
    expect(out!.verify.didDocument).toBe(`${homeOrigin}/a/${issuerAgent}/did.json`);
    expect(out!.verify.definition).toBe(`${homeOrigin}/types/${estateMembershipProfile(homeOrigin).pins.definitionDigest}.json`);
    f.set.add('suspension');
    expect(await exportMembership(held, 'hope', expected, f.verify)).toBeNull();
    expect((await membershipView(held, 'hope', expected, f.verify)).standing).toBe('suspended');
  });
});
