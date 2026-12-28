// Real account proof construction and verification. Private storage, grants and
// chain observations here are in-memory fixtures. No deployment or remote writes.
import { expect, it, vi } from 'vitest';
import { keccak256, recoverAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  accountAnchorCommitment, accountCredentialBody, accountDigest, accountRequestBody, encodeAccountObject,
  newAccountAnchorSalt as hash, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { createPrivateMembershipClient, type MembershipReleaseReview } from '../../home/src/home/private-membership.js';
import { createMembershipSources, membershipDecisionDigest, type MembershipDecisionRecords } from '../src/organization-member-decisions.js';
import { BOUND_MEMBERSHIP_PROFILE, boundMembershipAgreement, boundMembershipWrapper, createMembershipIntroduction,
  signMembershipPresentation } from '@ap-home/shared/membership-exchange';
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

const bound = () => ({ profile: BOUND_MEMBERSHIP_PROFILE, policyDigest: hash(), baseAgreementDigest: hash() });

async function fixture(boundHolder?: ReturnType<typeof bound>) {
  const state = { t, allowed: true, status: 'clear', owner: member };
  const now = () => state.t;
  const s = pilot.parse({ chainId, org, profile: scope.profile, type: 'ap.organization-member-pilot.v1',
    boundHolder, agreementDigest: boundHolder ? boundMembershipAgreement(boundHolder) : hash(), policyDigest: hash(), definitionDigest: hash(), termsContext: 'urn:ap:church',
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
  const request = async (purpose = 'workshop-admission', retentionSeconds = 0, pairing = channelBinding) => encodeAccountObject(await secureAccountBody(
    'ApRequestV1', accountRequestBody({ agreement: pins, holder, issuer, 'verifier': workshopDid, definitionDigest, purpose, now: t,
      channelBinding: pairing, retentionSeconds, onwardSharing: false }),
    agreementDigest, { did: workshopDid, custodyEpoch: 1, signTypedData: d => service.signTypedData(d) }));
  const args = { key, request: await request(), channelBinding };
  const present = async () => signMembershipPresentation({ ...channel, ...args, ...proof, issuer, credential: record.credential });
  return { state, run, s, person, church, now, head, record, args, key, store, storage, request, present, servicePorts, env, read,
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

async function boundFixture() {
  const pins = bound(), f = await fixture(pins);
  const { agreementDigest, definitionDigest, policyDigest } = f.s;
  const factoryCalldata = '0xabcdef01';
  const plan = { chainId, baseAgreementDigest: pins.baseAgreementDigest, policyDigest: pins.policyDigest,
    address: member as Hex, factory: ('0x' + '4'.repeat(40)) as Hex,
    factoryCalldata, initializationDigest: keccak256(factoryCalldata) } as const;
  const observed: string[] = [];
  const reader = f.env.ORGANIZATION_MEMBER_BOUND_HOLDER = {
    policyDigest: Promise.resolve(plan.policyDigest), enrollment: async () => plan,
    async readBoundHolderSignature(q) {
      if (q.address !== member || q.agreementDigest !== agreementDigest || q.chainId !== chainId ||
          q.wrapper !== boundMembershipWrapper(plan, q.innerSignature) ||
          await recoverAddress({ hash: q.digest, signature: q.innerSignature }) !== f.person.address)
        return { kind: 'refused' } as const;
      observed.push(q.purpose);
      return { kind: 'verified', block: f.head, deployed: false, path: 'simulated-6492', custodyEpoch: 0 } as const;
    },
  } satisfies NonNullable<MembershipSessionEnv['ORGANIZATION_MEMBER_BOUND_HOLDER']>;
  const reviews: MembershipReleaseReview[] = [];
  const sign = vi.fn((digest: Hex) => f.person.sign({ hash: digest }));
  const options = { plan, holder, issuer, workshopDid, agreementDigest, now: f.now, sign,
    send: f.run, async approve(r: MembershipReleaseReview) { reviews.push(r); return r.releaseDigest; } };
  const client = createPrivateMembershipClient(options);
  const scopeDigest = accountDigest(scope);
  const episode = { status: 'active', membershipEpoch: 1, membershipUntil: t + 1500, admittedAt: new Date((t - 60) * 1000).toISOString() };
  const body = { scopeDigest, agreementDigest, chainId, custodyEpoch: 1, signer: org, decision: episode, purpose: 'admission' as const };
  const admissionDigest = membershipDecisionDigest(body);
  const admission = { ...body, signature: await f.church.sign({ hash: admissionDigest }) };
  const draft = { scopeDigest, agreementDigest, chainId, custodyEpoch: 0, signer: member,
    decision: { ...episode, admissionDigest }, purpose: 'acceptance' as const };
  async function enroll() {
    const acceptance = await client.signAcceptance(draft);
    const situationDigest = accountDigest({ ...draft.decision, acceptanceDigest: membershipDecisionDigest(acceptance) });
    const consent = { org, member, profile: scope.profile, chainId, requestDigest: f.record.requestDigest, status: 'active',
      revision: 1, termsContext: f.s.termsContext, maxHeadAgeSeconds: f.s.maxHeadAgeSeconds,
      maxAnchorDelaySeconds: f.s.maxAnchorDelaySeconds, definitionDigest, agreementDigest, policyDigest,
      validFrom: t - 1, validUntil: t + 60 };
    const envelope = { scopeDigest, agreementDigest, chainId, custodyEpoch: 0, signer: member, purpose: 'consent',
      decision: { owner: member, scopeDigest, situationDigest, consent } };
    const challenge = { subject: holder, issuer, agreementDigest, definitionDigest, created: t, expires: t + 60, nonce: hash() };
    let stored: Parameters<MembershipDecisionRecords['commit']>[0] | undefined;
    const sources = createMembershipSources({
      pilot: f.env.ORGANIZATION_MEMBER_PILOT!, now: f.now, boundHolder: reader, accounts: f.servicePorts,
      readRecord: async () => null, readMandate: async () => null,
      records: {
        situation: async () => ({ admission, acceptance }), approval: async () => null,
        consent: async () => stored?.control && { envelope: stored.envelope, challenge: stored.control.challenge },
        control: async () => stored?.control,
        draft: async () => stored ? null : { scope, envelope, challenge },
        async commit(input) { if (stored) return null; stored = input; return { accepted: true }; },
      },
    });
    f.env.ORGANIZATION_MEMBER_DECISIONS = sources.decisions;
    return { acceptance, sources, consent, stored: () => stored };
  }
  return { ...f, reader, observed, reviews, sign, options, client, draft, enroll, plan };
}

it('accepts membership and signs a separate church release for consent and subject control', async () => {
  const f = await boundFixture();
  const { acceptance, consent, sources, stored } = await f.enroll();
  expect(await f.client.consent()).toEqual({ toolId: 'credential.request', args: { org, credentialType: 'OrganizationMember' } });
  expect(f.reviews.map(r => [r.purpose, r.recipient])).toEqual([['acceptance', issuer], ['consent', issuer]]);
  expect(acceptance.releaseDigest).not.toBe(stored()!.envelope.releaseDigest);
  expect(stored()!.envelope.releaseDigest).toBe(f.reviews[1]!.releaseDigest);
  expect(stored()!.control?.wrapper).not.toEqual(stored()!.envelope.wrapper);
  expect(f.observed).toEqual(expect.arrayContaining(['relationship-acceptance', 'credential-consent', 'credential-subject']));
  expect((await sources.holder.readAuthorization(accountDigest(scope)))?.consent).toEqual(consent);
  expect(f.sign).toHaveBeenCalledTimes(3);
  stored()!.envelope.releaseDigest = acceptance.releaseDigest;
  expect(await sources.holder.readAuthorization(accountDigest(scope))).toBeNull();
  await expect(f.client.consent()).rejects.toThrow();
  expect(f.sign).toHaveBeenCalledTimes(3);
});

it('binds each workshop disclosure and keeps setup and openings out of the replay ledger', async () => {
  const f = await boundFixture();
  expect(await f.client.check(f.key)).toMatchObject({ result: 'valid', issuer, holder });
  expect(await f.run({ action: 'check', key: f.key })).toBeNull();
  expect(await f.run({ ...f.intro, profile: BOUND_MEMBERSHIP_PROFILE })).toBeNull();
  const pairing = hash();
  const { channelBinding } = await f.client.introduce(pairing);
  await expect(f.client.introduce(pairing)).rejects.toThrow();
  const request = await f.request(undefined, 0, channelBinding);
  const args = { key: f.key, request, channelBinding };
  const response = await f.client.present(args);
  expect(response).toMatchObject({ request, channelBinding, opening: f.record.opening });
  expect(f.observed).toEqual(['agent-introduction', 'credential-presentation']);
  expect(f.reviews.map(r => [r.purpose, r.recipient])).toEqual([['introduction', workshopDid], ['presentation', workshopDid]]);
  expect(f.reviews[0]!.releaseDigest).not.toEqual(f.reviews[1]!.releaseDigest);
  await expect(f.client.present(args)).rejects.toThrow();
  expect(f.sign).toHaveBeenCalledTimes(2);
  const ledger = JSON.stringify(Array.from(f.storage));
  for (const secret of [f.plan.factory, f.plan.factoryCalldata, f.record.opening, member, org, workshop])
    expect(ledger).not.toContain(secret);
});

it('prevents mode switching, plan substitution, unapproved signing and declined presentations', async () => {
  const f = await boundFixture();
  const { options, plan } = f;
  expect(() => createPrivateMembershipClient({ ...options, plan: { ...plan, initializationDigest: hash() } })).toThrow();
  expect(() => createPrivateMembershipClient({ ...options, holder: holder.replace('pkh', 'sa') })).toThrow();
  const no = createPrivateMembershipClient({ ...options, approve: async () => null });
  await expect(no.signAcceptance(f.draft)).rejects.toThrow();
  await expect(no.introduce(hash())).rejects.toThrow();
  await expect(f.client.signAcceptance({ ...f.draft, extra: true })).rejects.toThrow();
  expect(f.sign).not.toHaveBeenCalled();
  await f.enroll();
  await expect(no.consent()).rejects.toThrow();
  expect(f.sign).toHaveBeenCalledOnce();
  const { channelBinding } = await f.client.introduce(hash());
  const args = { key: f.key, request: await f.request(undefined, 0, channelBinding), channelBinding };
  await expect(no.present(args)).rejects.toThrow();
  await expect(f.client.present(args)).rejects.toThrow();
  expect(f.sign).toHaveBeenCalledTimes(2);
  const other = await fixture();
  expect(await other.run({ action: 'check', key: other.key, profile: BOUND_MEMBERSHIP_PROFILE })).toBeNull();
  expect(await other.run({ ...other.intro, wrapper: boundMembershipWrapper(plan, await f.sign(hash())) })).toBeNull();
});

it('rejects a substituted wrapper, changed enrollment, stale proof or missing private reader', async () => {
  const f = await boundFixture();
  const tamper = createPrivateMembershipClient({ ...f.options, send: async command =>
    f.run({ ...command, wrapper: boundMembershipWrapper(f.plan, await f.sign(hash())) }) });
  await expect(tamper.introduce(hash())).rejects.toThrow();
  const { channelBinding } = await f.client.introduce(hash());
  f.env.ORGANIZATION_MEMBER_BOUND_HOLDER = { ...f.reader,
    enrollment: async () => ({ ...f.plan, factory: ('0x' + '5'.repeat(40)) as Hex }) };
  await expect(f.client.present({ key: f.key, request: await f.request(undefined, 0, channelBinding), channelBinding })).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
  f.env.ORGANIZATION_MEMBER_BOUND_HOLDER = f.reader;
  f.state.t += 40;
  await expect(f.client.introduce(hash())).rejects.toThrow();
  delete f.env.ORGANIZATION_MEMBER_BOUND_HOLDER;
  await expect(f.client.check(f.key)).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
});

it('never looks up another participant’s private plan or an unapproved organization', async () => {
  const f = await boundFixture();
  const inspect = vi.spyOn(f.reader, 'enrollment');
  const input = { action: 'draft', org, member, purpose: 'consent', profile: BOUND_MEMBERSHIP_PROFILE };
  expect(await f.run(input, workshop)).toBeNull();
  expect(await f.run({ ...input, org: workshop })).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
});

it('rejects consent for another valid introduction with the same pairing code', async () => {
  const f = await boundFixture();
  const pairing = hash();
  const commands: object[] = [];
  const capture = () => createPrivateMembershipClient({ ...f.options, send: async body => { commands.push(body); return null; } });
  await expect(capture().introduce(pairing)).rejects.toThrow();
  await expect(capture().introduce(pairing)).rejects.toThrow();
  expect(f.reviews[0]!.releaseDigest).not.toEqual(f.reviews[1]!.releaseDigest);
  expect(await f.run({ ...commands[1], releaseDigest: f.reviews[0]!.releaseDigest })).toBeNull();
  expect(f.observed).toEqual([]);
  expect(await f.run(commands[1])).toMatchObject({ channelBinding: expect.any(String) });
  expect(await f.run(commands[0])).toBeNull();
});
