// The independent signature reader is a fixture here. organization-member-pilot exercises real account proofs.
import { expect, it, vi } from 'vitest';
import { accountDigest, encodeAccountObject, type AccountCredentialDecision } from '@agenticprimitives/verifiable-credentials/account';
import { membershipRecordKey } from '../src/org-membership-record.js';
import { runMembershipDelivery, type MembershipDeliveryPorts } from '../src/organization-member-delivery.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { organizationRequestKey } from '../src/organization-member-request.js';

const hash = (id: number) => accountDigest({ id });
const chainId = 31337, org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), steward = '0x' + '3'.repeat(40);
const profile = 'ap-account-v1', t = 1800000000;
const iso = (n: number) => new Date(n * 1000).toISOString().replace('.000Z', 'Z');
const identity = membershipScope(chainId, org, member, profile);
const scope = { ...identity, steward, requestDigest: hash(1), mandateDigest: hash(2), admittedAt: iso(t - 100) };
const pins = { definitionDigest: hash(3), policyDigest: hash(4), agreementDigest: hash(5) };
const pilot = { ...pins, profile, org, chainId, type: 'ap.organization-member-pilot.v1', termsContext: 'urn:test',
  maxHeadAgeSeconds: 15, maxAnchorDelaySeconds: 300, participants: [accountDigest(identity)], validFrom: t - 10, validUntil: t + 300 };
const evidence = { ...pins, scopeDigest: accountDigest(scope), membershipEpoch: 1, membershipUntil: t + 5000,
  credentialValidFrom: t - 5, credentialValidUntil: t + 4000, admissionDigest: hash(6), acceptanceDigest: hash(7),
  approvalDigest: hash(8), consentDigest: hash(9), controlDigest: hash(10) };
const reservation = accountDigest({ organization: identity.organization, member, membershipEpoch: 1, profile, type: identity.credentialType });
const job = { reservation, bindingDigest: accountDigest({ reservation, evidence }), agreementDigest: pins.agreementDigest };
const order = { ...scope, ...evidence, ...job, observedAt: t, freshUntil: t + 30 };
const vc = { ...pins, issuer: identity.issuer, type: ['VerifiableCredential', identity.credentialType],
  validFrom: iso(evidence.credentialValidFrom), validUntil: iso(evidence.credentialValidUntil),
  credentialSubject: { id: identity.subject, member: true, organization: identity.organization } };
const released = { order, credential: encodeAccountObject(vc), opening: 'private' };
const checks = { outcome: 'passed' } as const;
const valid: AccountCredentialDecision = { result: 'valid', securedDigest: accountDigest(vc), checks: {
  contents: checks, issuer_proof: checks, issuer_trust: checks, validity: checks, issuance_anchor: checks, suspension: checks, revocation: checks,
} };
function scenario() {
  const records = new Map<string, unknown>();
  records.set(organizationRequestKey(profile, member), {
    type: 'ap.organization-member-request.v1', org, member, accountProfile: profile, requestDigest: scope.requestDigest,
  });
  records.set(membershipRecordKey(member), {
    type: 'ap.org.membership.v1', organizationAgent: org, memberAgent: member, admittedAt: scope.admittedAt,
  });
  const release = vi.fn<MembershipDeliveryPorts['source']['release']>().mockResolvedValue(released);
  const current = vi.fn(async () => true);
  const verifyForHolder = vi.fn(async (): Promise<AccountCredentialDecision> => valid);
  const receiveOnce = vi.fn(async () => true);
  const writeSubjectRecord = vi.fn(async () => ({ ok: true }));
  const p: MembershipDeliveryPorts = { now: () => t, chainId, pilot: JSON.stringify(pilot), source: { release, current },
    holder: { verifyForHolder, receiveOnce }, readSubjectRecord: async (owner, key) => owner === org ? records.get(key) : null,
    writeSubjectRecord };
  return { p, records, release, current, verifyForHolder, receiveOnce, writeSubjectRecord };
}

it('rejects malformed, expired and cross-chain jobs without asking the church for a credential', async () => {
  const { p, release } = scenario();
  for (const ref of [{ ...job, member }, { ...job, agreementDigest: hash(4) }, null, {}, { ...job, reservation: 'invalid' }])
    expect(await runMembershipDelivery(ref, p)).toBe('refused');
  for (const change of [{ chainId: 10 }, { pilot: 'bad' }, { now: () => pilot.validUntil }, { now: () => t - 11 }])
    expect(await runMembershipDelivery(job, { ...p, ...change })).toBe('refused');
  expect(release).not.toHaveBeenCalled();
});

it('checks the full binding, participant, request, admission and credential before the holder proof check', async () => {
  const { p, release, verifyForHolder, records } = scenario();
  for (const change of [{ bindingDigest: hash(7) }, { reservation: hash(9) }])
    expect(await runMembershipDelivery({ ...job, ...change }, p)).toBe('refused');
  for (const change of [{ participants: [hash(3)] }, { policyDigest: hash(8) }, { definitionDigest: hash(7) }])
    expect(await runMembershipDelivery(job, { ...p, pilot: JSON.stringify({ ...pilot, ...change }) })).toBe('refused');
  for (const result of [null, { ...released, order: { ...order, freshUntil: t } },
    { ...released, credential: encodeAccountObject({ ...vc, issuer: identity.subject }) }]) {
    release.mockResolvedValueOnce(result);
    expect(await runMembershipDelivery(job, p)).toBe('refused');
  }
  records.delete(membershipRecordKey(member));
  expect(await runMembershipDelivery(job, p)).toBe('refused');
  records.clear();
  expect(await runMembershipDelivery(job, p)).toBe('refused');
  expect(verifyForHolder).not.toHaveBeenCalled();
});

it('distinguishes unread status from rejection and refuses a changed proof or missing check', async () => {
  const { p, verifyForHolder, writeSubjectRecord } = scenario();
  verifyForHolder.mockResolvedValueOnce({ ...valid, result: 'indeterminate', reason: 'unread' });
  expect(await runMembershipDelivery(job, p)).toBe('retry');
  verifyForHolder.mockResolvedValueOnce({ ...valid, result: 'invalid', reason: 'revoked' })
    .mockResolvedValueOnce({ ...valid, securedDigest: hash(2) })
    .mockResolvedValueOnce({ ...valid, checks: { ...valid.checks, suspension: { outcome: 'not_checked' } } });
  for (let i = 0; i < 3; i++) expect(await runMembershipDelivery(job, p)).toBe('refused');
  expect(writeSubjectRecord).not.toHaveBeenCalled();
});

it('checks withdrawal both before recording the receipt and again before deposit', async () => {
  const { p, current, writeSubjectRecord, receiveOnce } = scenario();
  current.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await runMembershipDelivery(job, p)).toBe('refused');
  expect(writeSubjectRecord).not.toHaveBeenCalled();
  expect(await runMembershipDelivery(job, p)).toBe('refused');
  expect(writeSubjectRecord).toHaveBeenCalledOnce();
  expect(receiveOnce).not.toHaveBeenCalled();
});

it('stops at an expired observation, a backwards clock or a conflicting receipt', async () => {
  const { p, verifyForHolder, writeSubjectRecord, receiveOnce } = scenario();
  let time = t;
  p.now = () => time;
  for (const next of [t - 1, order.freshUntil]) {
    time = t;
    verifyForHolder.mockImplementationOnce(async () => { time = next; return valid; });
    expect(await runMembershipDelivery(job, p)).toBe('refused');
  }
  expect(writeSubjectRecord).not.toHaveBeenCalled();
  time = t;
  writeSubjectRecord.mockResolvedValueOnce({ ok: false });
  expect(await runMembershipDelivery(job, p)).toBe('refused');
  expect(receiveOnce).not.toHaveBeenCalled();
});

it('returns only a retry signal on transport failure and resumes the identical deposit', async () => {
  const { p, receiveOnce, release } = scenario();
  release.mockRejectedValueOnce(Error('protected ' + released.opening));
  receiveOnce.mockResolvedValueOnce(false);
  expect(await runMembershipDelivery(job, p)).toBe('retry');
  expect(await runMembershipDelivery(job, p)).toBe('retry');
  expect(await runMembershipDelivery(job, p)).toBe('delivered');
  expect(receiveOnce.mock.calls[0]).toEqual(receiveOnce.mock.calls[1]);
  expect(receiveOnce).toHaveBeenCalledTimes(2);
});
