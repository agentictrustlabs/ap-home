import { describe, expect, it, vi } from 'vitest';
import {
  bitstringStatusEntries, buildStatusListCredential, createStatusBitstring,
  encodeStatusList, issueVcJwt, setStatusBit, type IssueVcJwtOptions,
} from '@agenticprimitives/verifiable-credentials';
import { createHomeOfferVerifier, type HomeVerifierOptions } from '../src/federated-offers';
import type { BadgeType, Offer } from '../src/federated-credentials';

const now = 1_800_000_000_000;
const iso = (sec: number) => new Date(now + sec * 1_000).toISOString();
const hex = (char: string, n = 64) => ('0x' + char.repeat(n)) as `0x${string}`;
const expected = {
  subject: 'eip155:22:' + hex('2', 40), estate: 'test-estate', origin: 'https://home.example', audience: hex('8', 40),
  offerRef: 'ec1b52fd-a4ab-46d3-b205-95fc4ec8a708', name: 'new-name.me', operationId: hex('e'),
};
async function fixture(type: BadgeType, listStart = -1) {
  const email = type === 'EmailVerified';
  // Only tests mint an ephemeral key, and every signature is checked by Core.
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const address = hex(email ? '1' : '3', 40);
  const profile = {
    account: 'eip155:1:' + address, did: 'did:web:issuer.example:a:' + address, keyId: 'issue',
    publicKeyJwk: { ...await crypto.subtle.exportKey('jwk', keys.publicKey) },
    typeId: 'https://example.org/' + type, context: { holder: 'https://example.org/holder' },
    pins: { definitionDigest: hex('a'), policyDigest: hex('b') }, rootDigest: hex('c'), frameworkDigest: hex('d'),
    lifetimeSeconds: 600, revocationList: 'https://issuer.example/revoked', suspensionList: 'https://issuer.example/suspended',
  };
  const facet = { subjectAgent: address, keyId: profile.keyId, suite: 'es256-vc-jose',
    publicKeyJwk: profile.publicKeyJwk, credentialTypes: [profile.typeId] };
  const signing: IssueVcJwtOptions = { facet, signer: { alg: 'ES256',
    sign: async bytes => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)),
  } };
  const entries = bitstringStatusEntries({ ...profile, index: 51 });
  const member = type === 'EstateMember';
  // The issuer's member references begin with `b`.
  const offerRef = member ? 'b' + expected.offerRef.slice(1) : expected.offerRef;
  const subject = email ? { mailboxVerified: true } : member
    ? { estate: expected.estate, origin: expected.origin } : { name: expected.name, epoch: 2 };
  const sign = async (over: object = {}): Promise<Offer> => ({
    type, format: 'vc+jwt',
    credential: await issueVcJwt({
      '@context': ['https://www.w3.org/ns/credentials/v2', profile.context],
      id: 'urn:uuid:' + offerRef, type: ['VerifiableCredential', profile.typeId], issuer: profile.did,
      holder: expected.subject, validFrom: iso(-1), validUntil: iso(599),
      credentialSubject: subject, credentialProfile: profile.pins, credentialStatus: entries, ...over,
    }, signing),
  });
  const status = new Set<string>();
  const fetchStatusList = vi.fn(async (listId: string) => {
    const purpose = listId === profile.revocationList ? 'revocation' : 'suspension';
    const bits = createStatusBitstring();
    if (status.has(purpose)) setStatusBit(bits, 51, true);
    return issueVcJwt(buildStatusListCredential({ issuerDid: profile.did, listId, purpose,
      encodedList: await encodeStatusList(bits), validFrom: iso(listStart), validUntil: iso(300) }), signing);
  });
  const verifyOwner = vi.fn(async () => true);
  const readers: HomeVerifierOptions = {
    now: () => now, profiles: { EmailVerified: profile, NameRegistered: profile, ...(member ? { EstateMember: profile } : {}) },
    resolveFacet: async () => ({ ok: true, facet }), fetchStatusList, verifyOwner,
    resolveProtectedRole: async (_type, q) => ({
      decision: 'match', checkedAt: q.now, freshUntil: q.now + 60,
      leafDigest: hex('f'), path: [{ role: 'accreditor', subject: 'root' }, { role: 'issuer', subject: q.subject }],
    }),
  };
  const verify = createHomeOfferVerifier(readers);
  const check = async (over: object = {}) => verify(await sign(over), { ...expected, offerRef, type });
  return { sign, verify, check, readers, fetchStatusList, status, verifyOwner, subject, entries, offerRef };
}

describe('federated Home offers', () => {
  it('rechecks signed suspension, reinstatement and final revocation on every read', async () => {
    const f = await fixture('EmailVerified');
    const vc = await f.sign();
    const ask = () => f.verify(vc, { ...expected, type: 'EmailVerified' });
    expect(await ask()).toBe('valid');
    f.status.add('suspension');
    expect(await ask()).toBe('suspended');
    f.status.clear();
    expect(await ask()).toBe('valid');
    f.status.add('revocation');
    expect(await ask()).toBe('revoked');
    f.fetchStatusList.mockRejectedValueOnce(new Error('unavailable'));
    expect(await ask()).toBe('unknown');
  });
  it('uses one fresh signed pair per check, including a list published during a slow read', async () => {
    const f = await fixture('EmailVerified', 5);
    const p = f.readers.profiles.EmailVerified;
    const offer = await f.sign();
    let elapsed = 0;
    const fetchStatusList = vi.fn(async () => {
      elapsed += 17;
      return {revocation:await f.fetchStatusList(p.revocationList), suspension:await f.fetchStatusList(p.suspensionList),
        freshUntil:now / 1000 + 120};
    });
    const grant = vi.fn(f.readers.resolveProtectedRole);
    const verify = createHomeOfferVerifier({...f.readers, now:()=>now + elapsed * 1000,
      fetchStatusList, resolveProtectedRole:grant});
    const ask = () => verify(offer, {...expected, type:'EmailVerified'});
    expect(await ask()).toBe('valid');
    expect(grant.mock.calls[0][1].now).toBe(now / 1000 + 17);
    expect(fetchStatusList).toHaveBeenCalledTimes(1);
    f.status.add('suspension');
    expect(await ask()).toBe('suspended');
    f.status.add('revocation');
    expect(await ask()).toBe('revoked');
    expect(fetchStatusList).toHaveBeenCalledTimes(3);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('rejects a wrong list, stale head, lost grant, expiry during authorization and clock rollback', async () => {
    const f = await fixture('EmailVerified');
    const p = f.readers.profiles.EmailVerified;
    const offer = await f.sign();
    const revocation = await f.fetchStatusList(p.revocationList);
    const suspension = await f.fetchStatusList(p.suspensionList);
    const pair = {revocation, suspension, freshUntil:now / 1000 + 10};
    const ask = async (advance: number, change = {}, denied = false) => {
      let at = now;
      const verify = createHomeOfferVerifier({...f.readers, now:()=>at,
        fetchStatusList:async () => ({...pair, ...change}),
        resolveProtectedRole:async (type, q) => {
          at += advance * 1000;
          return denied ? {decision:'deny'} : f.readers.resolveProtectedRole(type, q);
        }});
      return verify(offer, {...expected, type:'EmailVerified'});
    };
    expect(await ask(9)).toBe('valid');
    expect(await ask(0, {suspension:revocation})).toBe('unknown');
    expect(await ask(0, {freshUntil:now / 1000})).toBe('unknown');
    expect(await ask(0, {freshUntil:now / 1000 + 301})).toBe('unknown');
    expect(await ask(0, {}, true)).toBe('unknown');
    expect(await ask(10)).toBe('unknown');
    expect(await ask(-1)).toBe('unknown');
  });

  it('refreshes the independent ownership timestamp and checks the final grant deadline', async () => {
    const f = await fixture('NameRegistered');
    let at = now;
    const verifyOwner = vi.fn(async () => {at += 20_000; return true;});
    const verify = createHomeOfferVerifier({...f.readers, now:()=>at, verifyOwner,
      resolveProtectedRole:async (type, q) => {at += 40_000; return f.readers.resolveProtectedRole(type, q);}});
    expect(await verify(await f.sign(), {...expected, type:'NameRegistered'})).toBe('unknown');
    expect(verifyOwner).toHaveBeenCalledWith(expect.objectContaining({nowSeconds:now / 1000 + 40}));
  });

  it('denies widened, unsigned, wrong-holder and misdirected signed statements', async () => {
    const f = await fixture('EmailVerified');
    const vc = await f.sign();
    expect(await f.verify({ ...vc, credential: 'unsigned' }, { ...expected, type: 'EmailVerified' })).toBe('unknown');
    expect(await f.check({ credentialSubject: { ...f.subject, email: 'private@example.test' } })).toBe('unknown');
    expect(await f.check({ holder: expected.subject.replace(':22:', ':33:') })).toBe('unknown');
    expect(await f.check({ credentialStatus: [f.entries[0]] })).toBe('unknown');
    expect(await f.check({ credentialProfile: { definitionDigest: hex('e') } })).toBe('unknown');
    f.fetchStatusList.mockClear();
    expect(await f.check({ credentialStatus: [{ ...f.entries[0], statusListCredential: 'https://elsewhere.example/r' }] })).toBe('unknown');
    expect(f.fetchStatusList).not.toHaveBeenCalled();
    f.readers.resolveProtectedRole = async () => ({ decision: 'indeterminate' });
    expect(await f.check()).toBe('unknown');
  });
  it('denies a target-only name and rechecks epoch against the exact settled operation', async () => {
    const f = await fixture('NameRegistered');
    expect(await f.check()).toBe('valid');
    expect(f.verifyOwner).toHaveBeenCalledWith({ subject: expected.subject, name: expected.name, epoch: 2,
      operationId: expected.operationId, nowSeconds: now / 1_000 });
    f.verifyOwner.mockResolvedValue(false);
    expect(await f.check()).toBe('unknown');
    f.verifyOwner.mockClear();
    expect(await f.check({ credentialSubject: { name: 'someone-else.me', epoch: 2 } })).toBe('unknown');
    expect(f.verifyOwner).not.toHaveBeenCalled();
  });
  it('holds a member credential only for this estate, this origin and this agent, with no chain owner read', async () => {
    const f = await fixture('EstateMember');
    const grant = vi.fn(f.readers.resolveProtectedRole);
    const verify = createHomeOfferVerifier({ ...f.readers, resolveProtectedRole: grant });
    const mine = { ...expected, offerRef: f.offerRef, type: 'EstateMember' as const };
    const vc = await f.sign();
    expect(await verify(vc, mine)).toBe('valid');
    expect(grant.mock.calls[0]![0]).toBe('EstateMember');
    expect(grant.mock.calls[0]![1]).toMatchObject({ purpose: 'estate.member', selectors: ['estate', 'origin'],
      assurance: 'estate-attested-membership', audience: expected.audience });
    expect(f.verifyOwner).not.toHaveBeenCalled();
    // The agent may also be named inside the claims. It is this agent or nothing.
    expect(await f.check({ credentialSubject: { id: expected.subject, ...f.subject } })).toBe('valid');
    expect(await f.check({ credentialSubject: { id: expected.subject.replace(/2{40}$/, '9'.repeat(40)), ...f.subject } })).toBe('unknown');
    // Another estate, origin, agent or audience is not this membership.
    expect(await f.check({ credentialSubject: { ...f.subject, estate: 'other-estate' } })).toBe('unknown');
    expect(await f.check({ credentialSubject: { ...f.subject, origin: 'https://other.example' } })).toBe('unknown');
    expect(await f.check({ credentialSubject: { estate: expected.estate } })).toBe('unknown');
    expect(await f.check({ credentialSubject: { ...f.subject, name: expected.name, epoch: 2 } })).toBe('unknown');
    expect(await f.check({ holder: expected.subject.replace(/2{40}$/, '9'.repeat(40)) })).toBe('unknown');
    expect(await verify(vc, { ...mine, estate: 'other-estate' })).toBe('unknown');
    expect(await verify(vc, { ...mine, origin: 'https://other.example' })).toBe('unknown');
    expect(await verify(vc, { ...mine, subject: expected.subject.replace(/2{40}$/, '9'.repeat(40)) })).toBe('unknown');
    // Status, accreditation and facet are checked as for every other type.
    f.status.add('suspension');
    expect(await verify(vc, mine)).toBe('suspended');
    f.status.clear();
    f.status.add('revocation');
    expect(await verify(vc, mine)).toBe('revoked');
    f.status.clear();
    expect(await createHomeOfferVerifier({ ...f.readers, resolveProtectedRole: async () => ({ decision: 'deny' }) })(vc, mine)).toBe('unknown');
    expect(await createHomeOfferVerifier({ ...f.readers, resolveFacet: async (k, c) => {
      const r = await f.readers.resolveFacet(k, c);
      return r.ok ? { ...r, facet: { ...r.facet, credentialTypes: ['https://example.org/NameRegistered'] } } : r;
    } })(vc, mine)).toBe('unknown');
    expect(f.verifyOwner).not.toHaveBeenCalled();
  });
  it('never reads a credential of one type as another, and refuses an unknown or unoffered type', async () => {
    const member = await fixture('EstateMember'), name = await fixture('NameRegistered');
    const memberVc = await member.sign(), nameVc = await name.sign();
    const asMember = { ...expected, offerRef: member.offerRef, type: 'EstateMember' as const };
    // A name credential offered as a member, and a member credential offered as a name.
    expect(await member.verify({ ...nameVc, type: 'EstateMember' }, asMember)).toBe('unknown');
    expect(await member.verify({ ...memberVc, type: 'NameRegistered' }, { ...expected, type: 'NameRegistered' })).toBe('unknown');
    expect(await member.verify(memberVc, { ...expected, type: 'NameRegistered' })).toBe('unknown');
    // A member reference that is not the issuer's member prefix.
    expect(await member.verify(memberVc, { ...asMember, offerRef: expected.offerRef })).toBe('unknown');
    // Not offered here, or not a type at all.
    expect(await name.verify(memberVc, asMember)).toBe('unknown');
    expect(await member.verify(memberVc, { ...asMember, type: 'Other' as never })).toBe('unknown');
    expect(member.verifyOwner).not.toHaveBeenCalled();
  });
});
