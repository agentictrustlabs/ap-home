// Real account proof construction and verification. Private storage, grants and
// chain observations here are in-memory fixtures. No deployment or remote writes.
import { expect, it, vi } from 'vitest';
import { recoverAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  accountAnchorCommitment, accountCredentialBody, accountDigest, accountRequestBody, encodeAccountObject,
  newAccountAnchorSalt as hash, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { createMembershipIntroduction, signMembershipPresentation } from '@ap-home/shared/membership-exchange';
import { membershipScope } from '../src/organization-member-profile.js';
import { agreement, pilot, type MemberHolder } from '../src/organization-member-providers.js';
import { organizationMemberAction, type MembershipSessionEnv } from '../src/organization-member-session.js';
import { membershipSharing } from '../src/organization-member-sharing.js';
import { MEMBER_VAULT_OP } from '../src/organization-member-vault.js';

const org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), workshop = '0x' + '3'.repeat(40);
const chainId = 31337, t = 1800000000;
const scope = membershipScope(chainId, org, member, 'ap-account-v1');
const workshopDid = 'did:pkh:eip155:' + chainId + ':' + workshop;
const { issuer, subject: holder, organization } = scope;

async function fixture() {
  const state = { t, allowed: true, status: 'clear', owner: member };
  const now = () => state.t;
  const s = pilot.parse({ chainId, org, profile: scope.profile, type: 'ap.organization-member-pilot.v1',
    agreementDigest: hash(), policyDigest: hash(), definitionDigest: hash(), termsContext: 'urn:ap:church',
    maxHeadAgeSeconds: 30, maxAnchorDelaySeconds: 60, validFrom: t - 1200, validUntil: t + 900,
    participants: [accountDigest(scope)] });
  const pins = agreement(s, organization);
  const { definitionDigest, agreementDigest } = s;
  const keyFor = () => privateKeyToAccount(generatePrivateKey());
  const church = keyFor(), person = keyFor(), service = keyFor();
  const proof = { custodyEpoch: 2, sign: (digest: Hex) => person.sign({ hash: digest }) };
  const signed = await secureAccountBody('ApCredentialV1', accountCredentialBody({
    agreement: pins, issuer, subject: holder, claims: { member: true, organization },
    definitionDigest, validFrom: t - 20, validUntil: t + 1800,
  }), agreementDigest, { did: issuer, custodyEpoch: 1, signTypedData: d => church.signTypedData(d) });
  const securedDigest = accountDigest(signed), salt = hash();
  const record = { type: 'ap.organization-member.v1', profile: scope.profile, credential: encodeAccountObject(signed),
    requestDigest: hash(), opening: hash() };
  const key = 'credential.received:organization:ap-account-v1:' + securedDigest;
  const issued = { timestamp: t - 5, hash: hash(), number: 11n };
  const head = { timestamp: t - 2, hash: hash(), number: 12n };
  const servicePorts: MemberHolder = {
    consent: vi.fn(async () => null), prepare: async () => null, claimDeposit: async () => false,
    standing: async opening => record.opening === opening ? { anchorSalt: salt } : null,
    status: async (_opening, q) => ({ kind: state.status === q.entry.statusPurpose ? 'set' : 'clear', block: head }),
    issuanceAnchor: async (_, q) => q.commitment === accountAnchorCommitment({ issuer, agreementDigest, securedDigest, salt })
      ? { kind: 'anchored', block: issued } : { kind: 'absent' },
    issuerTrust: async q => q.issuer === issuer ? { kind: 'trusted' } : { kind: 'untrusted', reason: 'unknown' },
    readAccountSignature: async q => {
      const expected = q.address === member ? person : q.address === org ? church : q.address === workshop ? service : null;
      return { kind: 'smart-agent', block: q.at === 'head' ? head : issued, custodyEpoch: q.address === member ? 2 : 1,
        signatureValid: !!expected && await recoverAddress({ hash: q.digest, signature: q.signature }) === expected.address };
    },
  };
  const env: MembershipSessionEnv = { CHAIN_ID: String(chainId), ORGANIZATION_MEMBER_PILOT: JSON.stringify(s),
    ORGANIZATION_MEMBER_WORKSHOP: workshopDid, ORGANIZATION_MEMBER_HOLDER: servicePorts };
  const storage = new Map<string, unknown>();
  const store = { get: async (k: string) => structuredClone(storage.get(k)), put: async (k: string, v: unknown) => storage.set(k, structuredClone(v)) };
  const read = vi.fn(() => ({ ok: true, owner: state.owner, key, record }));
  const call = async (owner: string, op: string, raw: unknown) => {
    if (owner !== member || op !== MEMBER_VAULT_OP || !state.allowed) return { ok: false };
    const c = raw as Record<string, unknown>;
    if (c.action === 'share') return membershipSharing(store, c.command, now());
    return c.action === 'read' && c.key === key ? read() : { ok: false };
  };
  const run = (input: unknown, who = member) => organizationMemberAction(env, who, input, call, now);
  const channel = { holder, 'verifier': workshopDid, agreementDigest, now: t };
  const { channelBinding, introduction } = await createMembershipIntroduction({
    ...channel, ...proof, chainId, pairingDigest: hash(),
  });
  const request = async (purpose = 'workshop-admission', retentionSeconds = 0) => encodeAccountObject(await secureAccountBody(
    'ApRequestV1', accountRequestBody({ agreement: pins, holder, issuer, 'verifier': workshopDid, definitionDigest, purpose, now: t,
      channelBinding, retentionSeconds, onwardSharing: false }),
    agreementDigest, { did: workshopDid, custodyEpoch: 1, signTypedData: d => service.signTypedData(d) }));
  const args = { key, request: await request(), channelBinding };
  const present = async () => signMembershipPresentation({ ...channel, ...args, ...proof, issuer, credential: record.credential });
  return { state, run, s, record, args, key, store, storage, request, present, servicePorts, env, read,
    intro: { action: 'introduce', introduction }, review: { action: 'review', ...args } };
}

it('uses the current member grant and current standing independently of expired storage consent', async () => {
  const f = await fixture();
  const check = { action: 'check', key: f.key };
  const result = await f.run(check);
  expect(result).toMatchObject({ result: 'valid', holder, issuer, 'verifier': workshopDid });
  expect(result).not.toHaveProperty('credential');
  expect(result).not.toHaveProperty('opening');
  expect(f.servicePorts.consent).not.toHaveBeenCalled();
  expect(await f.run({ ...check, owner: member })).toBeNull();
  expect(await f.run(check, workshop)).toBeNull();
  expect(await f.run({ ...check, key: f.key.replace('ap-account', 'ap-sa') })).toBeNull();
  expect(f.read).toHaveBeenCalledOnce();
  f.state.owner = workshop;
  expect(await f.run(check)).toBeNull();
  f.state.owner = member;
  f.state.status = 'suspension';
  expect(await f.run(check)).toEqual({ result: 'suspended' });
  f.state.status = 'revocation';
  expect(await f.run(check)).toEqual({ result: 'revoked' });
  f.state.status = 'clear';
  f.state.t += 31;
  expect(await f.run(check)).toEqual({ result: 'unverified' });
  f.state.allowed = false;
  expect(await f.run(check)).toBeNull();
});

it('checks the workshop and pending channel before opening any membership', async () => {
  const f = await fixture();
  expect(await f.run(f.review)).toBeNull();
  expect(await f.run(f.intro)).toEqual({ channelBinding: f.args.channelBinding });
  expect(await f.run(f.intro)).toBeNull();
  expect(await f.run({ ...f.review, channelBinding: hash() })).toBeNull();
  for (const request of [await f.request('marketing'), await f.request('workshop-admission', 60),
    f.args.request.replace(/"proofValue":"0x../, '"proofValue":"0xff00')]) {
    expect(await f.run({ ...f.review, request })).toBeNull();
  }
  f.env.ORGANIZATION_MEMBER_WORKSHOP = holder;
  expect(await f.run(f.review)).toBeNull();
  expect(f.read).not.toHaveBeenCalled();
});

it('releases the opening once to the signed matching presentation and never exposes a grant', async () => {
  const f = await fixture();
  await f.run(f.intro);
  const review = await f.run(f.review);
  expect(review).toEqual({ credential: f.record.credential, releaseDigest: expect.stringMatching(/^0x/) });
  const present = { action: 'present', ...f.args, presentation: await f.present() };
  expect(await f.run(present)).toBeNull();
  const approve = { ...f.args, action: 'approve', releaseDigest: review!.releaseDigest };
  expect(await f.run({ ...approve, releaseDigest: hash() })).toBeNull();
  expect(await f.run(approve)).toEqual({ approved: true });
  expect(await f.run(approve)).toBeNull();
  expect(await f.run({ ...present, presentation: present.presentation.replace('true', 'false') })).toBeNull();
  expect(await f.run({ ...present, request: await f.request() })).toBeNull();
  const result = await f.run(present);
  expect(result).toEqual({ request: f.args.request, channelBinding: f.args.channelBinding, presentation: present.presentation,
    opening: f.record.opening });
  expect(await f.run(present)).toBeNull();
  const ledger = JSON.stringify(Array.from(f.storage));
  for (const marker of [member, workshop, org, f.key, 'proofValue', f.record.opening]) expect(ledger).not.toContain(marker);
});

it('stops a later suspension, expired channel or grant loss even after approval', async () => {
  const f = await fixture();
  await f.run(f.intro);
  const review = await f.run(f.review);
  const present = { ...f.args, action: 'present', presentation: await f.present() };
  await f.run({ ...f.args, action: 'approve', releaseDigest: review!.releaseDigest });
  f.state.status = 'suspension';
  expect(await f.run(present)).toBeNull();
  f.state.status = 'clear';
  f.state.allowed = false;
  expect(await f.run(present)).toBeNull();
  f.state.allowed = true;
  f.state.t += 310;
  expect(await f.run(present)).toBeNull();
  expect(await f.run(f.intro)).toBeNull();
});

it('closes a declined introduction without releasing an opening or signing for the holder', async () => {
  const f = await fixture();
  await f.run(f.intro);
  const review = await f.run(f.review);
  expect(await f.run({ action: 'decline', channelBinding: f.args.channelBinding })).toEqual({ declined: true });
  expect(await f.run(f.review)).toBeNull();
  expect(await f.run({ ...f.args, action: 'approve', releaseDigest: review!.releaseDigest })).toBeNull();
  expect(await f.run(f.intro)).toBeNull();
  expect(f.read).toHaveBeenCalledOnce();
});
