import { expect, it, vi } from 'vitest';
import {
  accountCredentialBody, accountDigest, encodeAccountObject, newAccountAnchorSalt as digest, secureAccountBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { accessOrganizationCredential, organizationMemberVault } from '../src/organization-member-vault.js';
import { membershipScope } from '../src/organization-member-profile.js';

const org = '0x' + '1'.repeat(40), member = '0x' + '2'.repeat(40), profile = 'ap-account-v1';
const chainId = 31337, now = 1800000000;
async function fixture() {
  const { organization, subject, issuer, credentialType } = membershipScope(chainId, org, member, profile);
  const definitionDigest = digest(), policyDigest = digest(), requestDigest = digest();
  const agreement = { digest: digest(), chainId, termsContext: 'urn:ap:membership:1', maxHeadAgeSeconds: 10,
    clockSkewSeconds: 0, maxAnchorDelaySeconds: 60, maxSubjectControlSeconds: 60,
    definitions: [{ credentialType, policyDigest, definitionDigest, claims: ['member', 'organization'],
      acceptsClaims: (c: Readonly<Record<string, unknown>>) => c.member === true && c.organization === organization }] };
  const body = accountCredentialBody({ issuer, subject, definitionDigest, agreement, claims: { member: true, organization },
    validFrom: now, validUntil: now + 120 });
  // Credential proof verification is covered in the holder suite. This test starts after that gate.
  const signed = await secureAccountBody('ApCredentialV1', body, agreement.digest,
    { did: issuer, custodyEpoch: 0, signTypedData: async () => `0x${'ab'.repeat(65)}` });
  const key = `credential.received:organization:${profile}:${accountDigest(signed)}`;
  const record = { type: 'ap.organization-member.v1', credential: encodeAccountObject(signed), opening: digest(),
    requestDigest, profile } as const;
  const input = { member, record, requestDigest, consentRevision: 1, key, deadline: now + 10 };
  const store = { read: vi.fn(async (): Promise<unknown> => null), write: vi.fn(async () => {}),
    claim: vi.fn(async () => true), now: () => now };
  const execute = (changes = {}) => accessOrganizationCredential(member, chainId, { action: 'create', ...input, ...changes }, store);
  return { input, store, execute };
}

it('creates only the verified target with its approved consent revision and sends the service no VC or opening', async () => {
  const { input, store, execute } = await fixture();
  expect(await execute()).toEqual({ ok: true, result: 'saved' });
  expect(store.claim).toHaveBeenCalledWith({ key: input.key, member, chainId, recordDigest: accountDigest(input.record),
    consentRevision: 1, requestDigest: input.requestDigest, deadline: input.deadline });
  expect(store.write).toHaveBeenCalledWith(input.key, input.record);
  store.read.mockResolvedValue(input.record);
  expect(await execute()).toEqual({ ok: true, result: 'conflict' });
  expect(store.write).toHaveBeenCalledOnce();
});

it('refuses mismatched owners, deadlines, requests, target digests, malformed reads and withdrawn or late consent', async () => {
  const { input, store, execute } = await fixture();
  for (const changes of [{ member: org }, { requestDigest: digest() }, { deadline: now }, { deadline: now + 61 },
    { key: 'other' }, { key: input.key.slice(0, -66) + digest() }, { record: { ...input.record, profile: 'ap-sa-v1' } }]) {
    expect(await execute(changes)).toEqual({ ok: false });
  }
  expect(store.read).not.toHaveBeenCalled();
  store.claim.mockResolvedValueOnce(false);
  expect(await execute()).toEqual({ ok: false });
  store.claim.mockImplementationOnce(async () => { store.now = () => input.deadline; return true; });
  expect(await execute()).toEqual({ ok: false });
  expect(store.write).not.toHaveBeenCalled();
  for (const answer of [{}, { ok: true, key: input.key, owner: org, record: null },
    { ok: true, key: input.key, owner: member, record: null, result: 'saved', auditUnrecorded: 'incomplete' }]) {
    const vault = organizationMemberVault(async () => answer);
    expect(await vault.read(member, input.key)).toBeNull();
    expect(await vault.create(input)).toBe('refused');
  }
});
