import { describe, expect, it, vi } from 'vitest';
import {
  bitstringStatusEntries, buildStatusListCredential, createStatusBitstring, encodeStatusList, issueVcJwt, type IssueVcJwtOptions,
} from '@agenticprimitives/verifiable-credentials';
import { ESTATE_MEMBERSHIP_TYPE, buildEstateMembership, estateMembershipProfile, type MembershipExpectation } from '../src/estate-membership';
import { membershipServices } from '../src/estate-membership-home';
import { createMembershipTrust, type MembershipTrustOptions } from '../src/estate-membership-trust';
import { ESTATE_CREDENTIAL_TYPES } from '../src/estate-credential-types';
import { createMembershipTrustWorker } from '../src/estate-membership-trust-worker';
import { relayMembership } from '../src/estate-membership-worker';

const START = 1_800_000_000_000;
const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const homeOrigin = 'https://home.example';
const issuer = hex('1');
const pins = { homeOrigin, chainId: 22, issuer, accreditation: { uid: hex('a', 64), chainId: 22 }, rootDigest: hex('b', 64) };
const { definitionDigest } = estateMembershipProfile(homeOrigin).pins;
const question = (over: object = {}) => ({ issuer, typeId: ESTATE_MEMBERSHIP_TYPE, definitionDigest, now: START / 1000, ...over });
const accreditedBy = (root = pins.rootDigest) => vi.fn<MembershipTrustOptions['resolve']>(async () => ({ decision: 'accredited', root: { digest: root } }));
const ask = (trust: { fetch(r: Request): Promise<Response> }, body: unknown, init: { url?: string; headers?: Record<string, string> } = {}) =>
  trust.fetch(new Request(init.url ?? 'https://estate-membership-trust.internal/accredited',
    { method: 'POST', headers: { 'content-type': 'application/json', ...init.headers }, body: JSON.stringify(body) }));

describe('the estate’s membership trust reader', () => {
  it('says yes only for the pinned issuer, type and definition, with the walk judged at its own clock under the pinned root', async () => {
    const resolve = accreditedBy();
    const trust = createMembershipTrust({ pins, now: () => START, resolve });
    const r = await ask(trust, question({ now: START / 1000 - 30 }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ accredited: true, issuer, definitionDigest });
    expect(resolve).toHaveBeenCalledWith({ issuer: 'eip155:22:' + issuer, accreditation: pins.accreditation, credentialType: ESTATE_MEMBERSHIP_TYPE,
      typeDefinition: definitionDigest, at: START / 1000, rootDigest: pins.rootDigest });
  });
  it('answers for each row of the estate’s table under that row’s own definition, and never one row’s type under the other’s', async () => {
    const resolve = accreditedBy();
    const trust = createMembershipTrust({ pins, now: () => START, resolve });
    const email = ESTATE_CREDENTIAL_TYPES.email, emailDefinition = email.profile(homeOrigin).pins.definitionDigest;
    expect(emailDefinition).not.toBe(definitionDigest);
    const r = await ask(trust, question({ typeId: email.typeId, definitionDigest: emailDefinition }));
    expect(await r.json()).toEqual({ accredited: true, issuer, definitionDigest: emailDefinition });
    expect(resolve).toHaveBeenCalledWith({ issuer: 'eip155:22:' + issuer, accreditation: pins.accreditation, credentialType: email.typeId,
      typeDefinition: emailDefinition, at: START / 1000, rootDigest: pins.rootDigest });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(await (await ask(trust, question({ typeId: email.typeId }))).json()).toEqual({ accredited: false });
    expect(await (await ask(trust, question({ definitionDigest: emailDefinition }))).json()).toEqual({ accredited: false });
    expect(resolve).toHaveBeenCalledTimes(1);
  });
  it('says no, and asks nothing, about another issuer, type, definition or a clock that is not now', async () => {
    const resolve = accreditedBy();
    const trust = createMembershipTrust({ pins, now: () => START, resolve });
    for (const over of [{ issuer: hex('9') }, { typeId: 'urn:ap:Other' }, { definitionDigest: hex('c', 64) }, { now: START / 1000 - 600 }, { now: '1' }])
      expect(await (await ask(trust, question(over))).json()).toEqual({ accredited: false });
    expect(resolve).not.toHaveBeenCalled();
  });
  it('says no when the walk is indeterminate, unaccredited, under another root, unavailable or throws', async () => {
    const answers: Array<MembershipTrustOptions['resolve']> = [
      async () => ({ decision: 'indeterminate' }), async () => ({ decision: 'not_accredited' }), async () => null,
      async () => ({ decision: 'accredited' }), accreditedBy(hex('d', 64)), async () => { throw Error('chain_unavailable'); },
    ];
    for (const resolve of answers)
      expect(await (await ask(createMembershipTrust({ pins, now: () => START, resolve }), question())).json()).toEqual({ accredited: false });
  });
  it('refuses anything that is not its one private call', async () => {
    const trust = createMembershipTrust({ pins, now: () => START, resolve: accreditedBy() });
    expect((await ask(trust, question(), { url: 'https://estate-membership-trust.internal/other' })).status).toBe(403);
    expect((await ask(trust, question(), { headers: { authorization: 'Bearer x' } })).status).toBe(403);
    expect((await ask(trust, question(), { headers: { origin: homeOrigin } })).status).toBe(403);
    expect((await ask(trust, { ...question(), extra: 1 })).status).toBe(403);
    expect(() => createMembershipTrust({ pins: { ...pins, rootDigest: hex('0', 64) }, now: () => START, resolve: accreditedBy() })).toThrow('invalid_membership_trust');
  });
  it('binds its pins from the estate’s own settings, and nothing without the walk', async () => {
    const env = { CHAIN_ID: '22', BROKER_ISS: homeOrigin,
      ISSUER: JSON.stringify({ type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: issuer, chainId: 22, attestationRegistry: hex('5'), facets: [] }),
      ESTATE_MEMBERSHIP_TRUST_PINS: JSON.stringify({ accreditation: pins.accreditation, rootDigest: pins.rootDigest }),
      MEMBERSHIP_ACCREDITATION: { resolve: accreditedBy() } };
    expect(await (await ask(createMembershipTrustWorker(env, () => START), question())).json()).toMatchObject({ accredited: true });
    expect(() => createMembershipTrustWorker({ ...env, CHAIN_ID: '23' })).toThrow('invalid_membership_trust');
    expect(() => createMembershipTrustWorker({ ...env, MEMBERSHIP_ACCREDITATION: {} as never })).toThrow('invalid_membership_trust');
    expect(() => createMembershipTrustWorker({ ...env, ESTATE_MEMBERSHIP_TRUST_PINS: JSON.stringify({ accreditation: pins.accreditation, rootDigest: pins.rootDigest, issuer }) })).toThrow('invalid_membership_trust');
  });
});

describe('a real credential through the runtime’s verifier and this reader', () => {
  async function fixture() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const facet = { subjectAgent: issuer, keyId: 'issue', suite: 'es256-vc-jose',
      publicKeyJwk: { ...await crypto.subtle.exportKey('jwk', keys.publicKey) }, credentialTypes: ['OpenBadgeCredential', 'BitstringStatusListCredential'] };
    const signing: IssueVcJwtOptions = { facet, signer: { alg: 'ES256',
      sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, bytes as BufferSource)) } } as never;
    const issuerDid = 'did:web:home.example:a:' + issuer;
    const expected: MembershipExpectation = { homeOrigin, issuerDid, chainId: 22, member: hex('2') };
    const lists = { revocationList: homeOrigin + '/status/issue/revocation/0', suspensionList: homeOrigin + '/status/issue/suspension/0' };
    const iso = (sec: number) => new Date(START + sec * 1000).toISOString();
    const credential = await issueVcJwt(buildEstateMembership({ homeOrigin, issuerDid, estateName: 'Hope Estate', chainId: 22, member: expected.member,
      id: 'ec1b52fd-a4ab-46d3-b205-95fc4ec8a708', from: START / 1000 - 1, credentialStatus: bitstringStatusEntries({ ...lists, index: 7 }) }) as never, signing);
    const deps = { now: () => START, resolveFacet: async () => ({ ok: true as const, facet }) as never,
      statusList: async (path: string) => issueVcJwt(buildStatusListCredential({ issuerDid, listId: homeOrigin + '/status/' + path,
        purpose: path.includes('revocation') ? 'revocation' : 'suspension', encodedList: await encodeStatusList(createStatusBitstring()), validFrom: iso(-1), validUntil: iso(300) }), signing) };
    return { credential, expected, deps };
  }
  it('is valid with the reader bound, and never accredited without it or when the walk does not say so', async () => {
    const { credential, expected, deps } = await fixture();
    const bound = (resolve: MembershipTrustOptions['resolve']) =>
      membershipServices({ BROKER_ISS: homeOrigin, ESTATE_MEMBERSHIP_TRUST: createMembershipTrust({ pins, now: () => START, resolve }) }, deps);
    expect(await bound(accreditedBy()).verify(credential, expected)).toBe('valid');
    expect(await bound(async () => ({ decision: 'indeterminate' })).verify(credential, expected)).toBe('unknown');
    expect(await bound(accreditedBy(hex('d', 64))).verify(credential, expected)).toBe('unknown');
    expect(await membershipServices({ BROKER_ISS: homeOrigin }, deps).verify(credential, expected)).toBe('unknown');
  });
});

describe('the private relay to the issuer harness', () => {
  const token = 't'.repeat(43);
  const call = (vpc: { fetch(r: Request): Promise<Response> }, path = 'open', headers: Record<string, string> = {}, body = '{}') =>
    relayMembership(new Request('https://estate-membership-issuer.internal/v1/estate-membership/' + path,
      { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, body }), { MEMBERSHIP_VPC: vpc });
  it('carries the three calls to the loopback host with the runtime’s own caller, and relays only a 200', async () => {
    const fetch = vi.fn(async (_r: Request) => Response.json({ state: 'pending' }));
    const r = await call({ fetch }, 'advance');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ state: 'pending' });
    const sent = fetch.mock.calls[0]![0];
    expect(sent.url).toBe('http://127.0.0.1:8794/v1/estate-membership/advance');
    expect(sent.headers.get('x-ap-authorization')).toBe('Bearer ' + token);
    expect(sent.headers.has('authorization')).toBe(false);
    expect((await call({ fetch: async () => Response.json({ error: 'x' }, { status: 500 }) })).status).toBe(403);
    expect((await call({ fetch: async () => { throw Error('down'); } })).status).toBe(403);
  });
  it('refuses another path, a browser, a missing caller and an oversized body without reaching the host', async () => {
    const fetch = vi.fn(async () => Response.json({}));
    expect((await call({ fetch }, 'approval')).status).toBe(403);
    expect((await call({ fetch }, 'open', { origin: 'https://home.example' })).status).toBe(403);
    expect((await call({ fetch }, 'open', { authorization: 'Bearer short' })).status).toBe(403);
    expect((await call({ fetch }, 'open', {}, 'x'.repeat(20_001))).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
});
