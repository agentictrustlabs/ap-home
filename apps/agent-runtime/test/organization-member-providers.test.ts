// Spec 470. Exercise the private PKH pilot gates without a development package or service binding.
import { expect, it, vi } from 'vitest';
import {
  accountDigest, encodeAccountObject, newAccountAnchorSalt as digest, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { membershipScope } from '../src/organization-member-profile.js';
import { organizationMemberProviders, type OrganizationMemberEnv } from '../src/organization-member-providers.js';

const org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), other = '0x' + '3'.repeat(40);
const chainId = 31337, now = 1800000000, profile = 'ap-account-v1' as const;
const identity = membershipScope(chainId, org, member, profile);

async function fixture(expired = false) {
  const pins = { definitionDigest: digest(), policyDigest: digest(), agreementDigest: digest() };
  const settings = { org, profile, chainId, ...pins, termsContext: 'urn:ap:test:membership',
    maxHeadAgeSeconds: 60, maxAnchorDelaySeconds: 60, validFrom: now - 100, validUntil: now + 400 };
  const pilot = { ...settings, type: 'ap.organization-member-pilot.v1', participants: [accountDigest(identity)] };
  const requestDigest = digest(), scope = { ...identity, requestDigest, mandateDigest: digest(), steward: other,
    admittedAt: new Date((now - 120) * 1000).toISOString() };
  const consent = { ...settings, member, requestDigest, revision: 1, status: 'active' as const };
  const record = { type: 'ap.organization-member-request.v1', org, member, accountProfile: profile, requestDigest };
  const challenge = { issuer: identity.issuer, subject: identity.subject, definitionDigest: pins.definitionDigest,
    agreementDigest: pins.agreementDigest, nonce: digest(), created: now - (expired ? 60 : 1), expires: now + (expired ? 0 : 59) };
  // The synthetic account reader below decides signature approval.
  const signed = await secureAccountBody('ApSubjectControlV1', challenge, pins.agreementDigest, {
    did: identity.subject, custodyEpoch: 0, signTypedData: async () => `0x${'ab'.repeat(65)}`,
  });
  const situation = { status: 'active' as const, membershipEpoch: 3, membershipUntil: now + 3600,
    admissionDigest: digest(), acceptanceDigest: digest(), admittedAt: scope.admittedAt };
  const scopeDigest = accountDigest(scope);
  const approval = { ...situation, ...pins, scopeDigest, controlDigest: accountDigest(signed),
    validFrom: now - 10, validUntil: now + 60, credentialValidFrom: now, credentialValidUntil: now + 1800 };
  const observation = { situation, approval, observedAt: now, freshUntil: now + 60, scopeDigest };
  const prepare = vi.fn(async () => ({ requestDigest }));
  const signOnce = vi.fn(async () => 'pending' as const);
  const reserve = vi.fn(async () => 'reserved' as const);
  const authority: NonNullable<OrganizationMemberEnv['ORGANIZATION_MEMBER_AUTHORITY']> = {
    observe: async () => observation, control: async () => ({ challenge, statement: encodeAccountObject(signed) }),
    readAccountSignature: async () => ({ kind: 'smart-agent', custodyEpoch: 0, signatureValid: true,
      block: { number: 4n, hash: digest(), timestamp: now } }),
    lookup: async ({ reservation, bindingDigest }) => ({ reservation, bindingDigest, state: reserve.mock.calls.length ? 'reserved' : 'absent' }),
    reserve,
  };
  const env: OrganizationMemberEnv = {
    ORGANIZATION_MEMBER_PILOT: JSON.stringify(pilot), ORGANIZATION_MEMBER_SIGNER: { signOnce }, ORGANIZATION_MEMBER_AUTHORITY: authority,
    ORGANIZATION_MEMBER_HOLDER: { prepare, consent: async () => consent } as unknown as OrganizationMemberEnv['ORGANIZATION_MEMBER_HOLDER'],
  };
  const clock = { time: now };
  const setup = (patch: Partial<OrganizationMemberEnv> = {}) =>
    organizationMemberProviders({ ...env, ...patch }, chainId, async () => record, { read: vi.fn(), create: vi.fn() }, () => clock.time);
  const { organizationMemberRequester: requester, organizationMemberIssuer: issuer } = setup();
  const order = async () => {
    const approved = await issuer!.authorize(scope);
    if (!approved) throw Error('The control fixture must produce an initially authorized reservation');
    const { observedAt, freshUntil, ...evidence } = approved;
    const reservation = accountDigest({ organization: scope.organization, member, membershipEpoch: evidence.membershipEpoch,
      profile, type: scope.credentialType });
    return { ...scope, ...approved, reservation, bindingDigest: accountDigest({ reservation, evidence }) };
  };
  return { setup, clock, pilot, issuer: issuer!, requester: requester!, order, scope, authority, observation, consent, record, prepare, signOnce, reserve };
}

it('leaves the pilot unavailable without all service bindings, a live PKH policy and participants', async () => {
  const f = await fixture();
  for (const key of ['ORGANIZATION_MEMBER_PILOT', 'ORGANIZATION_MEMBER_SIGNER', 'ORGANIZATION_MEMBER_AUTHORITY', 'ORGANIZATION_MEMBER_HOLDER']) {
    expect(f.setup({ [key]: undefined })).toEqual({});
  }
  expect(f.setup({ ORGANIZATION_MEMBER_SIGNER: f.authority as never })).toEqual({});
  for (const change of [{ profile: 'ap-sa-v1' }, { chainId: 1 }, { validUntil: now }, { participants: [] }]) {
    expect(f.setup({ ORGANIZATION_MEMBER_PILOT: JSON.stringify({ ...f.pilot, ...change }) })).toEqual({});
  }
  expect(await f.requester.prepareOrResume(membershipScope(chainId, org, other, profile))).toBeNull();
  expect(f.prepare).not.toHaveBeenCalled();
});

it('withholds both operations when holder consent has expired or belongs to another agreement or account', async () => {
  const f = await fixture();
  expect(await f.requester.prepareOrResume(identity)).toMatchObject({ requestDigest: f.scope.requestDigest });
  const original = { ...f.consent };
  for (const change of [{ validUntil: now }, { member: other }, { requestDigest: digest() }, { agreementDigest: digest() }]) {
    Object.assign(f.consent, original, change);
    expect(await f.requester.prepareOrResume(identity)).toBeNull();
    expect(await f.issuer.authorize(f.scope)).toBeNull();
  }
});

it('requires the exact stored request and a fresh observation of the original admission', async () => {
  const f = await fixture();
  const initial = { ...f.record };
  for (const change of [{ member: other }, { accountProfile: 'ap-sa-v1' }, { org: other }, { requestDigest: digest() }]) {
    Object.assign(f.record, initial, change);
    expect(await f.issuer.authorize(f.scope)).toBeNull();
  }
  Object.assign(f.record, initial);
  f.observation.approval.credentialValidFrom = now - 121;
  expect(await f.issuer.authorize(f.scope)).toBeNull();
  f.observation.approval.credentialValidFrom = now;
  f.observation.observedAt = now - 61;
  expect(await f.issuer.authorize(f.scope)).toBeNull();
});

it('refuses a credential starting before the approval even when the admission predates both', async () => {
  const f = await fixture();
  const { approval } = f.observation;
  approval.credentialValidFrom = approval.validFrom - 1;
  expect(await f.issuer.authorize(f.scope)).toBeNull();
  approval.credentialValidFrom = approval.validFrom;
  expect(await f.issuer.authorize(f.scope)).toMatchObject({ credentialValidFrom: approval.validFrom });
});

it.each(['admission', 'release', 'consent revision', 'approval window', 'control', 'expired control', 'reservation', 'conflict'])(
  'prevents signing after a changed or invalid %s', async cause => {
    const f = await fixture(cause === 'expired control');
    const order = await f.order();
    if (cause === 'consent revision') f.consent.revision++;
    if (cause === 'approval window') f.observation.approval.validUntil--;
    if (cause === 'admission') f.observation.situation.admissionDigest = digest();
    if (cause === 'release') f.observation.approval.credentialValidUntil--;
    if (cause === 'control') f.authority.readAccountSignature = async () => ({ kind: 'unread', reason: 'unavailable' });
    if (cause === 'reservation') f.authority.lookup = async q => ({ state: 'reserved', bindingDigest: digest(), reservation: q.reservation });
    if (cause === 'conflict') f.authority.reserve = async () => 'conflict';
    expect(await f.issuer.issueOrResume(order)).toBeNull();
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.signOnce).not.toHaveBeenCalled();
  });

it('checks nonce expiry again when a slow signature observation arrives', async () => {
  const f = await fixture();
  const read = f.authority.readAccountSignature;
  f.authority.readAccountSignature = async q => { f.clock.time = now + 59; return read(q); };
  expect(await f.issuer.issueOrResume(await f.order())).toBeNull();
  expect(f.reserve).not.toHaveBeenCalled();
  expect(f.signOnce).not.toHaveBeenCalled();
});

it('reaches the configured signer only after the bound control is consumed and reservation read back', async () => {
  const f = await fixture();
  expect(await f.issuer.issueOrResume(await f.order())).toBe('pending');
  expect(f.reserve).toHaveBeenCalledOnce();
  expect(f.signOnce).toHaveBeenCalledOnce();
});
