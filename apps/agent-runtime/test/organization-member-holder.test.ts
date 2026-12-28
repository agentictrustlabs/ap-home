// The account verifier and signatures run here. The member's private consent, grant, atomic create,
// custody observations and finalized private batch reader are synthetic, with no network requests.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverAddress } from 'viem';
import {
  accountAnchorCommitment, accountCredentialBody, accountDigest, encodeAccountObject, newAccountAnchorSalt,
  secureAccountBody, type AccountAgreementPins, type verifyAccountCredential,
} from '@agenticprimitives/verifiable-credentials/account';
import { membershipScope } from '../src/organization-member-profile.js';
import {
  organizationMemberHolder, type OrganizationMemberConsent, type OrganizationMemberHolderPorts, type OrganizationMemberRecord,
} from '../src/organization-member-holder.js';

const org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), other = '0x' + '3'.repeat(40);
const now = 1800000000, chainId = 31337;
type SaSuite = {
  accountCredentialBody: typeof accountCredentialBody;
  secureAccountBody: typeof secureAccountBody;
  verifyAccountCredential: typeof verifyAccountCredential;
};
async function fixture(sa?: SaSuite) {
  const profile = sa ? 'ap-sa-v1' : 'ap-account-v1';
  const { issuer, subject, organization } = membershipScope(chainId, org, member, profile);
  const key = privateKeyToAccount(generatePrivateKey());
  const requestDigest = newAccountAnchorSalt();
  const definitionDigest = accountDigest({ type: 'OrganizationMember' });
  const policyDigest = accountDigest({ issuer, organization, profile });
  const agreementDigest = accountDigest({ definitionDigest, policyDigest });
  const grants = new Map<string, OrganizationMemberRecord>();
  const requests = new Map<string, string>();
  const approval: OrganizationMemberConsent = {
    org, member, chainId, profile, requestDigest, definitionDigest, policyDigest, agreementDigest,
    maxHeadAgeSeconds: 10, maxAnchorDelaySeconds: 60, termsContext: 'urn:ap:terms:organization:v1',
    validFrom: now - 15, validUntil: now + 600, status: 'active', revision: 2,
  };
  const agreement: AccountAgreementPins = {
    chainId, termsContext: approval.termsContext, clockSkewSeconds: 0, maxSubjectControlSeconds: 60,
    maxHeadAgeSeconds: 10, maxAnchorDelaySeconds: 60, digest: agreementDigest,
    definitions: [{ credentialType: 'OrganizationMember', definitionDigest, policyDigest, claims: ['organization', 'member'],
      acceptsClaims: c => c.organization === organization && c.member === true }],
  };
  const request = { consentDigest: accountDigest(approval), profile: approval.profile, requestDigest, definitionDigest, policyDigest, agreementDigest, issuer, subject, freshUntil: now + 60 };
  const state = {
    time: now, grant: true, writes: 0, approval: approval as OrganizationMemberConsent | null,
    block: { timestamp: now - 10, number: 22n, hash: newAccountAnchorSalt() },
    head: { timestamp: now - 3, number: 30n, hash: newAccountAnchorSalt() },
  };
  const evidence = new Map<string, { salt: ReturnType<typeof newAccountAnchorSalt>; commitment: string }>();
  async function issue() {
    const suite = sa ?? { accountCredentialBody, secureAccountBody };
    const body = suite.accountCredentialBody({ issuer, subject, agreement, definitionDigest, claims: { organization, member: true },
      validFrom: now - 11, validUntil: now + 300 });
    const credential = await suite.secureAccountBody('ApCredentialV1', body, agreementDigest, {
      did: issuer, custodyEpoch: 1, signTypedData: t => key.signTypedData(t),
    });
    const securedDigest = accountDigest(credential);
    const salt = newAccountAnchorSalt(), opening = newAccountAnchorSalt();
    evidence.set(opening, { salt, commitment: accountAnchorCommitment({ issuer, agreementDigest, salt, securedDigest }) });
    return { key: `credential.received:organization:${profile}:${securedDigest}`,
      delivery: { credential: encodeAccountObject(credential), opening }, securedDigest };
  }
  const first = await issue();
  const ports: OrganizationMemberHolderPorts = {
    now: () => state.time,
    consent: async reference => reference === approval.requestDigest ? state.approval : null,
    readAccountSignature: async q => ({
      kind: 'smart-agent', custodyEpoch: 1, block: state.block,
      signatureValid: q.chainId === chainId && q.address === org && q.at !== 'head' &&
        await recoverAddress({ hash: q.digest, signature: q.signature }) === key.address,
    }),
    issuerTrust: async q => q.issuer === issuer && q.issuedAt.hash === state.block.hash ? { kind: 'trusted' } : { kind: 'untrusted', reason: 'unknown' },
    standing: async opening => evidence.has(opening) ? { anchorSalt: evidence.get(opening)!.salt } : null,
    issuanceAnchor: async (opening, q) => evidence.get(opening)?.commitment === q.commitment
      ? { kind: 'anchored', block: state.block } : { kind: 'absent' },
    status: async opening => evidence.has(opening) ? { kind: 'clear', block: state.head } : { kind: 'unread', reason: 'no page' },
    read: async (owner, key) => state.grant && owner === member ? { owner, key, record: grants.get(key) ?? null } : null,
    async create(i) {
      if (!state.grant || i.member !== member || !state.approval || state.time >= i.deadline ||
          i.consentRevision !== state.approval.revision || i.requestDigest !== state.approval.requestDigest) return 'refused';
      if (requests.has(i.requestDigest) || grants.has(i.key)) return 'conflict';
      requests.set(i.requestDigest, i.key);
      grants.set(i.key, structuredClone(i.record));
      state.writes++;
      return 'saved';
    },
    ...(sa ? { verifySa: sa.verifyAccountCredential } : {}),
  };
  const holder = organizationMemberHolder(ports);
  return { holder, ports, issue, request, ...first, state, grants, approval,
    receive: () => holder.receiveOnce(member, first.key, request, first.delivery),
    check: () => holder.verifyForHolder(request, first.delivery) };
}

describe('direct organization membership in the person agent', () => {
  it('runs the pinned PKH verifier, enforces a status-limited deadline and saves one exact private record', async () => {
    const f = await fixture();
    const create = vi.spyOn(f.ports, 'create');
    expect(await f.check()).toMatchObject({ result: 'valid', securedDigest: f.securedDigest });
    expect(f.state.writes).toBe(0);
    expect(await Promise.all([f.receive(), f.receive(), f.receive()])).toEqual([true, true, true]);
    expect(f.state.writes).toBe(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ member, key: f.key, consentRevision: 2, deadline: now + 8 });
    expect(f.grants.get(f.key)).toEqual({ type: 'ap.organization-member.v1', profile: 'ap-account-v1',
      requestDigest: f.request.requestDigest, ...f.delivery });
    expect(await organizationMemberHolder(f.ports).receiveOnce(member, f.key, f.request, f.delivery)).toBe(true);
    expect(f.state.writes).toBe(1);
  });
  const root = process.env.AP_ISSUER_CORE;
  if (root) it('requires the exact SA suite and refuses to substitute the PKH verifier', async () => {
    const url = pathToFileURL(resolve(root, 'packages/verifiable-credentials/dist/account.js'));
    const { selectAccountExchange } = await import(/* @vite-ignore */ url.href);
    const f = await fixture(selectAccountExchange('sa'));
    expect(await f.receive()).toBe(true);
    delete f.ports.verifySa;
    expect(await f.check()).toMatchObject({ result: 'unsupported_profile' });
    expect(await f.receive()).toBe(false);
  });
  it.each([
    { org: other }, { member: other }, { chainId: 1 }, { requestDigest: newAccountAnchorSalt() }, { profile: 'ap-sa-v1' as const },
    { agreementDigest: newAccountAnchorSalt() }, { definitionDigest: newAccountAnchorSalt() }, { policyDigest: newAccountAnchorSalt() },
    { validUntil: now }, { validFrom: now + 1 }, { revision: 3 },
  ])('pins the exact holder consent before consulting the private opening %j', async change => {
    const f = await fixture();
    f.state.approval = { ...f.approval, ...change };
    const standing = vi.spyOn(f.ports, 'standing');
    expect((await f.check()).result).not.toBe('valid');
    expect(await f.receive()).toBe(false);
    expect(standing).not.toHaveBeenCalled();
  });
  it('never uses an issuer assertion as the holder decision or accepts altered bytes', async () => {
    const f = await fixture();
    const malformed = [' ' + f.delivery.credential, f.delivery.credential.replace(org, other),
      f.delivery.credential.replace('"member":true', '"member":true,"role":"extra"')];
    for (const credential of malformed) {
      expect((await f.holder.verifyForHolder(f.request, { ...f.delivery, credential })).result).not.toBe('valid');
    }
    const wrongOpening = (await f.issue()).delivery.opening;
    expect((await f.holder.verifyForHolder(f.request, { ...f.delivery, opening: wrongOpening })).result).not.toBe('valid');
    f.ports.readAccountSignature = async () => ({ kind: 'smart-agent', custodyEpoch: 1, block: f.state.block, signatureValid: false });
    expect(await f.receive()).toBe(false);
    expect(f.grants.size).toBe(0);
  });
  it('refuses stale, missing or inconsistent standing and trust loss even after verification', async () => {
    const f = await fixture();
    expect((await f.check()).result).toBe('valid');
    const clear = f.ports.status;
    for (const purpose of ['suspension', 'revocation']) {
      f.ports.status = async (opening, q) => q.entry.statusPurpose === purpose ? { kind: 'set', block: f.state.head } : clear(opening, q);
      expect(await f.receive()).toBe(false);
    }
    f.ports.status = async () => ({ kind: 'clear' });
    expect(await f.receive()).toBe(false);
    for (const block of [{ ...f.state.head, timestamp: now + 1 }, { ...f.state.head, timestamp: now - 11 },
      { ...f.state.head, number: f.state.block.number }, { ...f.state.head, number: 19n }]) {
      f.ports.status = async () => ({ kind: 'clear', block });
      expect(await f.receive()).toBe(false);
    }
    f.ports.status = async (opening, q) => q.entry.statusPurpose === 'suspension'
      ? { kind: 'clear', block: { ...f.state.head, hash: newAccountAnchorSalt() } } : clear(opening, q);
    expect(await f.receive()).toBe(false);
    f.ports.status = clear;
    f.ports.issuerTrust = async () => ({ kind: 'untrusted', reason: 'withdrawn' });
    expect(await f.receive()).toBe(false);
    expect(f.grants.size).toBe(0);
  });
  it('refuses storage for the wrong owner, destination, scope or read capability', async () => {
    const f = await fixture();
    expect(await f.holder.receiveOnce(other, f.key, f.request, f.delivery)).toBe(false);
    expect(await f.holder.receiveOnce(member, 'credential.membership:home', f.request, f.delivery)).toBe(false);
    f.ports.read = async () => ({ owner: other, key: f.key, record: null });
    expect(await f.receive()).toBe(false);
    f.ports.read = async () => null;
    expect(await f.receive()).toBe(false);
    expect(f.state.writes).toBe(0);
  });
  it('observes a consent withdrawal or a racing new approval before saving', async () => {
    const f = await fixture();
    const create = vi.spyOn(f.ports, 'create');
    f.ports.read = async (owner, key) => {
      f.state.approval = { ...f.approval, revision: 3 };
      return { owner, key, record: null };
    };
    expect(await f.receive()).toBe(false);
    expect(create).not.toHaveBeenCalled();
    f.state.approval = null;
    expect(await f.receive()).toBe(false);
  });
  it.each(['grant', 'deadline', 'revision'])('honors a lost %s at the atomic commit', async change => {
    const f = await fixture();
    const create = f.ports.create;
    f.ports.create = async i => {
      if (change === 'grant') f.state.grant = false;
      if (change === 'deadline') f.state.time = i.deadline;
      if (change === 'revision') f.state.approval = { ...f.approval, revision: 3 };
      return create(i);
    };
    expect(await f.receive()).toBe(false);
    expect(f.state.writes).toBe(0);
  });
  it('requires a grant-protected read back after a positive or conflicting write', async () => {
    const f = await fixture();
    f.ports.create = async () => 'saved';
    expect(await f.receive()).toBe(false);
    f.ports.create = async () => 'conflict';
    expect(await f.receive()).toBe(false);
  });
  it('recovers a lost acknowledgement only with an identical private record and a fresh check', async () => {
    const f = await fixture();
    const create = f.ports.create;
    f.ports.create = async i => { await create(i); throw Error(i.record.opening); };
    expect(await f.receive()).toBe(false);
    expect(await f.receive()).toBe(true);
    f.state.grant = false;
    expect(await f.receive()).toBe(false);
    f.state.grant = true;
    const second = await f.issue();
    expect(await f.holder.receiveOnce(member, second.key, f.request, second.delivery)).toBe(false);
    f.grants.set(f.key, { ...f.grants.get(f.key)!, opening: 'replaced' });
    expect(await f.receive()).toBe(false);
    expect(f.state.writes).toBe(1);
  });
  it('does not reveal private standing errors or use a broken reader as consent', async () => {
    const f = await fixture();
    f.ports.standing = async () => { throw Error(f.delivery.opening); };
    expect(await f.check()).toMatchObject({ result: 'indeterminate' });
    expect(JSON.stringify(await f.check())).not.toContain(f.delivery.opening);
    expect(await f.receive()).toBe(false);
  });
});
