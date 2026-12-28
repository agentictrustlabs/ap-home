// Spec 470. Disposable Anvil accounts and production source reader. No AP1 access.
// Only the private source storage, mandate service and local finality relay are fixtures.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import {
  boundAcceptanceRelease, boundMembershipAgreement, boundIssuerRelease,
} from '@ap-home/shared/membership-exchange';
import { prepareUndeployedMember } from './organization-member-predeployment.js';
import { membershipDecisionDigest, membershipDecisionTypedData, reviewMembership, type MembershipDecisionInput } from '@ap-home/shared/membership-decision';
import {
  accountDigest, encodeAccountObject, newAccountAnchorSalt as digest, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { createMembershipSources, type MembershipDecisionRecords } from '../src/organization-member-decisions.js';
import { membershipSource, type MembershipSourceEnv } from '../src/organization-member-installation.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { membershipRecordKey } from '../src/org-membership-record.js';
import { organizationRequestKey } from '../src/organization-member-request.js';

const account = (v: string) => '0x' + v.repeat(40);
const setup = (org = account('a'), member = account('b'), steward = account('c'), t = 1800000000, chainId = 31337) => {
  const scope = membershipScope(chainId, org, member, 'ap-account-v1'), id = accountDigest(scope);
  const pins = { agreementDigest: digest(), definitionDigest: digest(), policyDigest: digest() };
  const limits = { termsContext: 'urn:example:membership', maxHeadAgeSeconds: 60, maxAnchorDelaySeconds: 30 };
  const settings = { type: 'ap.organization-member-pilot.v1', profile: scope.profile, org, chainId, ...pins, ...limits,
    participants: [id], validFrom: t - 100, validUntil: t + 3600 };
  const admittedAt = new Date((t - 10) * 1000).toISOString();
  const requestDigest = digest(), mandateDigest = digest();
  const approvalScope = { ...scope, admittedAt, requestDigest, steward, mandateDigest };
  const release = accountDigest(approvalScope);
  const consentTarget = { purpose: 'consent' as const, chainId, org, member, signer: member };
  const approvalTarget = { ...consentTarget, purpose: 'approval' as const, signer: steward };
  const mandate = { mandateDigest, organization: scope.organization, scopeDigest: release, steward,
    capability: 'credential.issue' as const, observedAt: t, freshUntil: t + 60 };
  const fact = { membershipEpoch: 1, membershipUntil: t + 3000, admittedAt, status: 'active' as const };
  return { org, member, steward, t, chainId, scope, id, pins, limits, settings, approvalScope, requestDigest,
    release, consentTarget, approvalTarget, mandate, fact };
};

function fixture(v: ReturnType<typeof setup>, reader?: MembershipSourceEnv['ORGANIZATION_MEMBER_BOUND_HOLDER']) {
  const { t, id, member, org, scope, settings, mandate, release, chainId } = v;
  const records: MembershipDecisionRecords = {
    situation: vi.fn(async () => null), consent: vi.fn(async () => null), approval: vi.fn(async () => null),
    control: vi.fn(async () => null), draft: vi.fn(async () => null), commit: vi.fn(async () => null),
  };
  const readRecord = vi.fn(async () => 'allowed');
  const readMandate = vi.fn(async (): Promise<typeof mandate | null> => mandate);
  const readAccountSignature = vi.fn(async () => ({ kind: 'unread' as const, reason: 'unavailable' }));
  const certificate = { type: 'ap.organization-member-source.v1', pilotDigest: accountDigest(settings),
    chainId, genesisHash: digest(), townEpoch: 'test',
    approvedAccounts: { codeHashes: [digest()], implementations: [account('d')] } };
  const env = (role: string): MembershipSourceEnv => ({
    ORGANIZATION_MEMBER_PILOT: JSON.stringify(settings), ORGANIZATION_MEMBER_SOURCE: JSON.stringify({ ...certificate, role }),
    ORGANIZATION_MEMBER_BOUND_HOLDER: reader, PRIVATE_RECORDS: records, RPC_URL: 'https://local.invalid', TOWN_FINALITY: { async verifiedHead() { return null; } },
    ...(role === 'church' && { CHURCH_VAULT: { readRecord } }),
    ...(role !== 'holder' && { MANDATE_VERIFIER: { readMandate, async bindMandate() { return null; } } }),
  });
  const now = () => t;
  const sources = createMembershipSources({ pilot: JSON.stringify(settings), accounts: { readAccountSignature },
    records, readMandate, readRecord, now, boundHolder: reader });
  return { ...sources, now, env, certificate, readMandate, readRecord, readAccountSignature, records,
    id, member, org, scope, release };
}

it('requires per-role source bindings, a live cohort, and matching chain and pilot pins', () => {
  const { env, now, certificate } = fixture(setup());
  const church = env('church');
  for (const role of ['decisions', 'church', 'signer', 'holder'] as const) {
    expect(membershipSource(role, env(role), now)).toBeDefined();
  }
  for (const bad of [
    { MANDATE_VERIFIER: undefined }, { CHURCH_VAULT: undefined }, { TOWN_FINALITY: undefined },
    { RPC_URL: 'http://example.org' }, { ORGANIZATION_MEMBER_PILOT: '{}' },
    { ORGANIZATION_MEMBER_SOURCE: JSON.stringify({ ...certificate, role: 'church', pilotDigest: digest() }) },
    { ORGANIZATION_MEMBER_SOURCE: env('holder').ORGANIZATION_MEMBER_SOURCE },
  ]) expect(() => membershipSource('church', { ...church, ...bad } as MembershipSourceEnv, now)).toThrow('membership_source_unconfigured');
  expect(() => membershipSource('church', church, () => now() + 3600)).toThrow('membership_source_unconfigured');
  expect(() => membershipSource('holder', { ...env('holder'), CHURCH_VAULT: church.CHURCH_VAULT }, now)).toThrow();
});

it('keeps records and the chain reader scoped even if a private caller asks a different question', async () => {
  const v = setup(), f = fixture(v);
  const { member, org, scope, approvalScope } = v;
  for (const key of [membershipRecordKey(member), organizationRequestKey(scope.profile, member)])
    expect(await f.church.readRecord(org, key)).toBe('allowed');
  for (const key of ['vault:*', 'credential.issued:' + member, membershipRecordKey(v.steward),
    organizationRequestKey('ap-sa-v1', member)]) expect(await f.church.readRecord(org, key)).toBeNull();
  expect(f.readRecord).toHaveBeenCalledTimes(2);
  expect(await f.church.readSituation({ ...approvalScope, steward: member })).toBeNull();
  expect(await f.holder.readSituation({ ...scope, issuer: scope.subject })).toBeNull();
  expect(await f.holder.readAuthorization(digest())).toBeNull();
  expect(await f.decisions.draft({ ...v.consentTarget, signer: v.steward })).toBeNull();
  expect(await f.church.readMandate({ ...approvalScope, requestDigest: digest() })).toBeNull();
  expect(await f.church.readMandate(approvalScope)).toEqual(v.mandate);
  f.readMandate.mockResolvedValueOnce({ ...v.mandate, freshUntil: v.t });
  expect(await f.church.readMandate(approvalScope)).toBeNull();
  for (const fn of [f.records.situation, f.records.consent, f.records.draft, f.readAccountSignature])
    expect(fn).not.toHaveBeenCalled();
});

const core = process.env.AP_ISSUER_CORE;
const fromCore = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(core!, 'packages', file)).href);
it.runIf(core).each([false, true])('checks all four signed decisions with real accounts, predeployment=%s', async bound => {
  const { startLocalChain } = await fromCore('chain-state-viem/test/integration/local-chain.ts');
  const { guardNetwork } = await fromCore('chain-state-viem/test/integration/network-guard.ts');
  const chain = await startLocalChain(), guard = guardNetwork(chain.pins.rpcUrl);
  const local = fetch;
  try {
    const church = await chain.createAgent(), admin = await chain.createAgent();
    const pre = bound ? await prepareUndeployedMember(chain) : undefined;
    const maya = pre?.person ?? await chain.createAgent('passkey');
    const { rpcUrl, chainId, genesisHash, approvedAccounts } = chain.pins;
    const v = setup(church.address.toLowerCase(), maya.address.toLowerCase(), admin.address.toLowerCase(), chain.clock.now, chainId);
    const plan = pre && { ...pre.descriptor, baseAgreementDigest: v.pins.agreementDigest, policyDigest: pre.reader.policyDigest };
    if (plan) {
      const { baseAgreementDigest, policyDigest } = plan;
      v.pins.agreementDigest = boundMembershipAgreement(plan);
      Object.assign(v.settings, { agreementDigest: v.pins.agreementDigest,
        boundHolder: { profile: 'ap-bound-holder-v1', baseAgreementDigest, policyDigest } });
    }
    const lookups = vi.fn(async (q: { chainId: number; member: string; agreementDigest: Hex }) =>
      plan && q.chainId === v.chainId && q.member === v.member && q.agreementDigest === v.pins.agreementDigest ? plan : null);
    const checks = pre && vi.fn(pre.reader.readBoundHolderSignature.bind(pre.reader));
    const f = fixture(v, pre && checks ? {
      policyDigest: pre.reader.policyDigest, readBoundHolderSignature: checks, enrollment: lookups,
    } : undefined);
    const { org, member, steward, fact, scope, id, pins, limits, t, approvalScope, release, requestDigest } = v;
    // Only the test maps this HTTPS read URL to the guarded disposable node.
    vi.stubGlobal('fetch', (url: string | Request, options?: RequestInit) =>
      local(url === 'https://local.invalid' ? rpcUrl : url, options));
    const source = <R extends Parameters<typeof membershipSource>[0]>(role: R) => {
      const env = f.env(role);
      env.ORGANIZATION_MEMBER_SOURCE = JSON.stringify({ ...f.certificate, role, genesisHash, approvedAccounts: {
        codeHashes: approvedAccounts.codeHashes, implementations: approvedAccounts.implementations.map((s: string) => s.toLowerCase()),
      } });
      env.TOWN_FINALITY = { async verifiedHead() {
        const block = await chain.client.getBlock({ blockTag: 'finalized' });
        return { height: Number(block.number), hash: block.hash, timestamp: Number(block.timestamp), stateRoot: block.stateRoot, epoch: 'test' };
      } };
      return membershipSource(role, env, () => chain.clock.now);
    };
    const holderSigner = pre ? { did: pre.person.did, custodyEpoch: 0, signTypedData: pre.person.custodian.sign }
      : await chain.signer(maya);
    const msg = async (agent: typeof maya, purpose: MembershipDecisionInput['purpose'], decision: object, challenge?: object, receipt?: Hex):
      Promise<MembershipDecisionInput & { signature: Hex; wrapper?: Hex; scopeDigest: Hex; agreementDigest: Hex }> => {
      const wallet = agent === maya ? holderSigner : await chain.signer(agent);
      const envelope = { chainId, signer: agent.address.toLowerCase(), purpose, scopeDigest: purpose === 'approval' ? release : id,
        agreementDigest: pins.agreementDigest, decision, custodyEpoch: wallet.custodyEpoch };
      if (pre && plan && agent === maya) {
        const releaseDigest = purpose === 'acceptance'
          ? boundAcceptanceRelease({ envelope, issuer: scope.issuer, plan })
          : receipt ?? boundIssuerRelease({ review: reviewMembership({ scope, envelope, challenge }, v.consentTarget, t)!, plan });
        const signature: Hex = await pre.person.custodian.signDigest(membershipDecisionDigest({ ...envelope, releaseDigest }));
        return { ...envelope, signature, wrapper: pre.wrap(signature), releaseDigest };
      }
      const signature: Hex = await wallet.signTypedData(membershipDecisionTypedData(envelope));
      return { ...envelope, signature };
    };
    const admission = await msg(church, 'admission', fact), admissionDigest = membershipDecisionDigest(admission);
    const acceptance = await msg(maya, 'acceptance', { ...fact, admissionDigest });
    const situation = { ...fact, admissionDigest, acceptanceDigest: membershipDecisionDigest(acceptance) };
    const pair = { admission, acceptance };
    f.records.situation = async key => key === id ? pair : null;
    expect((await source('church').readSituation(approvalScope))?.situation).toEqual(situation);
    expect((await source('holder').readSituation(scope))?.situation).toEqual(situation);
    f.records.situation = async () => ({ ...pair, acceptance: { ...acceptance, signature: admission.signature } });
    expect(await source('holder').readSituation(scope)).toBeNull();
    f.records.situation = async () => pair;
    const consent = { member, org, ...pins, ...limits, chainId, profile: scope.profile, status: 'active' as const,
      requestDigest, revision: 1, validFrom: t, validUntil: t + 1200, delivery: 'after-publication' as const };
    const authorization = { owner: member, consent, scopeDigest: id, situationDigest: accountDigest(situation) };
    const challenge = { issuer: scope.issuer, subject: scope.subject, definitionDigest: pins.definitionDigest,
      agreementDigest: pins.agreementDigest, nonce: digest(), created: t, expires: t + 60 };
    const signed = await msg(maya, 'consent', authorization, challenge);
    const proof = await secureAccountBody('ApSubjectControlV1', challenge, pins.agreementDigest, holderSigner);
    const control = { challenge, statement: encodeAccountObject(proof), ...(pre && { wrapper: pre.wrap(proof.proof.proofValue) }) };
    const approval = { ...situation, ...pins, scopeDigest: release, controlDigest: accountDigest(proof), validFrom: t,
      validUntil: t + 600, credentialValidFrom: t, credentialValidUntil: t + 1800 };
    const approved = await msg(admin, 'approval', approval);
    const { signature: holderSig, wrapper, releaseDigest, ...holderMsg } = signed, { signature: orgSig, ...orgMsg } = approved;
    f.records.draft = async target => target.purpose === 'consent' ? { scope, envelope: holderMsg, challenge }
      : { scope: approvalScope, envelope: orgMsg };
    f.records.control = async key => key === release ? control : null;
    const writes: string[] = [];
    f.records.commit = async (submission, deadline) => {
      const { purpose } = submission.envelope;
      if (writes.includes(purpose) || deadline > t + 60) return null;
      if (purpose === 'consent') expect(submission.envelope).toEqual(signed);
      writes.push(purpose);
      return { accepted: true };
    };
    const review = await source('decisions').draft(v.consentTarget);
    expect(review?.envelope.signer).toBe(member);
    const submission = { scope: { ...scope, profile: 'ap-account-v1' as const },
      envelope: { ...holderMsg, signature: holderSig, purpose: 'consent' as const, decision: authorization,
        ...(wrapper && { wrapper }) }, control, ...(releaseDigest && { releaseDigest }) };
    if (pre && plan) {
      for (const bad of [
        { releaseDigest: undefined }, { releaseDigest: digest() },
        { envelope: { ...submission.envelope, wrapper: control.wrapper } },
        { control: { ...control, wrapper } }, { control: { ...control, wrapper: undefined } },
      ]) expect(await source('decisions').submit({ ...submission, ...bad })).toBeNull();
      lookups.mockResolvedValueOnce({ ...plan, initializationDigest: digest() });
      expect(await source('decisions').submit(submission)).toBeNull();
      f.records.situation = async () => ({ ...pair, acceptance: { ...acceptance, releaseDigest: digest() } });
      expect(await source('church').readSituation(approvalScope)).toBeNull();
      f.records.situation = async () => pair;
    }
    expect(await source('decisions').submit({ ...submission, control: { ...control,
      challenge: { ...challenge, nonce: digest() } } })).toBeNull();
    expect(await source('decisions').submit({ ...submission, envelope: { ...submission.envelope, signature: orgSig } })).toBeNull();
    expect(writes).toHaveLength(0);
    expect(await source('decisions').submit(submission)).toEqual({ accepted: true });
    expect(await source('decisions').submit(submission)).toBeNull();
    const record = (envelope: typeof signed) => bound ? { envelope, challenge } : envelope;
    if (pre) {
      f.records.consent = async () => signed;
      expect(await source('holder').readAuthorization(id)).toBeNull();
      f.records.consent = async () => ({ envelope: signed, challenge: { ...challenge, nonce: digest() } });
      expect(await source('holder').readAuthorization(id)).toBeNull();
    }
    f.records.consent = async () => record(signed);
    expect(await source('holder').readAuthorization(id)).toEqual(authorization);
    if (pre) {
      const approved = (nonce: typeof challenge, request = requestDigest) =>
        source('holder').confirmControl(id, request, accountDigest(consent), accountDigest(nonce));
      expect(await approved(challenge)).toBe(true);
      expect(await approved(challenge, digest())).toBe(false);
      // Both signatures are genuine. Only the challenge on the current receipt is usable.
      const other = { ...challenge, nonce: digest() };
      const otherConsent = await msg(maya, 'consent', authorization, other);
      expect(await approved(other)).toBe(false);
      f.records.consent = async () => ({ envelope: otherConsent, challenge: other });
      expect(await approved(other)).toBe(true);
      expect(await approved(challenge)).toBe(false);
    }
    const withdrawn = { ...authorization, consent: { ...consent, status: 'withdrawn', revision: 2 } };
    f.records.consent = async () => record({ ...signed, decision: withdrawn });
    expect(await source('holder').readAuthorization(id)).toBeNull();
    // The withdrawal names the receipt it ends. A withdrawal grants no new disclosure.
    f.records.consent = async () => record(await msg(maya, 'consent', withdrawn, challenge, releaseDigest));
    expect(await source('holder').readAuthorization(id)).toEqual(withdrawn);
    f.readMandate.mockResolvedValueOnce(null);
    expect(await source('decisions').draft(v.approvalTarget)).toBeNull();
    expect((await source('decisions').draft(v.approvalTarget))?.envelope.signer).toBe(steward);
    const releaseInput = { scope: { ...approvalScope, profile: 'ap-account-v1' as const },
      envelope: { ...approved, purpose: 'approval' as const, decision: approval } };
    f.readMandate.mockResolvedValueOnce(null);
    expect(await source('decisions').submit(releaseInput)).toBeNull();
    expect(await source('decisions').submit(releaseInput)).toEqual({ accepted: true });
    expect(writes).toEqual(['consent', 'approval']);
    f.records.approval = async () => ({ ...approved, signature: holderSig });
    expect(await source('church').readApproval(approvalScope)).toBeNull();
    f.records.approval = async () => approved;
    expect(await source('church').readApproval(approvalScope)).toEqual(approval);
    const evidence = { ...pins, scopeDigest: release, approvalDigest: accountDigest(approval), consentDigest: accountDigest(consent),
      membershipEpoch: fact.membershipEpoch, admissionDigest, acceptanceDigest: situation.acceptanceDigest,
      controlDigest: approval.controlDigest, membershipUntil: fact.membershipUntil, credentialValidFrom: t,
      credentialValidUntil: approval.credentialValidUntil };
    const reservation = accountDigest({ organization: scope.organization, member, membershipEpoch: fact.membershipEpoch,
      profile: scope.profile, type: scope.credentialType });
    const order = { ...approvalScope, ...evidence, reservation, bindingDigest: accountDigest({ reservation, evidence }),
      observedAt: t, freshUntil: t + 60 };
    expect(await source('signer').claims(order)).toEqual({ organization: scope.organization, member: true });
    f.readMandate.mockResolvedValueOnce(null);
    expect(await source('signer').claims(order)).toBeNull();
    expect(await source('signer').claims({ ...order, approvalDigest: digest() })).toBeNull();
    if (pre && checks) {
      expect(new Set(checks.mock.calls.map(([q]) => q.purpose))).toEqual(
        new Set(['relationship-acceptance', 'credential-consent', 'credential-subject']));
      await pre.unchanged();
      await pre.deploy();
      checks.mockClear();
      f.records.consent = async () => record(signed);
      expect((await source('holder').readSituation(scope))?.situation).toEqual(situation);
      expect(await source('holder').readAuthorization(id)).toEqual(authorization);
      const checksAfterDeployment = await Promise.all(checks.mock.results.map(x => x.value));
      expect(checksAfterDeployment).toHaveLength(2);
      for (const check of checksAfterDeployment) expect(check).toMatchObject({ deployed: true, path: 'unwrapped-1271' });
    }
    await chain.rotateCustodian(admin);
    expect(await source('church').readApproval(approvalScope)).toBeNull();
    chain.clock.now += 61;
    expect(await source('holder').readSituation(scope)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    guard.restore();
    await chain.stop();
    expect(guard.refused).toEqual([]);
  }
}, 180000);
