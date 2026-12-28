import { describe, it, expect } from 'vitest';
import { badgeFromVaultRecord, revokedDigests, jwtIssuer, accountAddress, humanCredentialType, w3cBadge, isCredentialRecordType, organizationMembershipBadge } from './credential-badges';

const MEMBER = '0x1111111111111111111111111111111111111111';
const ORG = '0x2222222222222222222222222222222222222222';
const D = '0x' + 'ab'.repeat(32);
const rel = { type: 'ap.relationship-credential.v1', kind: 'has-member', subject: MEMBER, object: ORG, chainId: 1, issuedAt: '2026-11-01T00:00:00Z', termsDigest: '0x' + '00'.repeat(32), signatures: { subject: '0x', object: '0x' } };
const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('credential badges', () => {
  it('reads only the credential families', () => {
    expect(isCredentialRecordType(`relationships.credential:${D}`)).toBe(true);
    expect(isCredentialRecordType(`credential.anonymous:${D}`)).toBe(true);
    expect(isCredentialRecordType('relationships.data')).toBe(false);
    expect(isCredentialRecordType(`credential.issued:${D}`)).toBe(false); // what an org ISSUED is not its badge
  });

  it('a relationship is the SUBJECT\'s badge, never the object\'s roster entry', () => {
    const b = badgeFromVaultRecord(`relationships.credential:${D}`, rel, MEMBER, new Set());
    expect(b).toMatchObject({ kind: 'relationship', title: 'Member', issuer: ORG, status: 'held' });
    expect(badgeFromVaultRecord(`relationships.credential:${D}`, rel, ORG, new Set())).toBeNull();
  });

  it('a revocation on record marks the badge revoked', () => {
    const revoked = revokedDigests([`relationships.credential:${D}`, `relationships.revocation:${D.toUpperCase().replace('0X', '0x')}`]);
    expect(badgeFromVaultRecord(`relationships.credential:${D}`, rel, MEMBER, revoked)?.status).toBe('revoked');
  });

  it('an anonymous credential shows claim NAMES and its issuer, never values, and claims no verification', () => {
    const jwt = `${b64url({ alg: 'ES256' })}.${b64url({ iss: `eip155:34348:${ORG}`, age: '0000021' })}.sig~disclosure`;
    expect(jwtIssuer(jwt)).toBe(`eip155:34348:${ORG}`);
    const b = badgeFromVaultRecord(`credential.anonymous:${D}`, { type: 'ap.anonymous-credential.v1', jwt, claimSchema: ['member', 'age'], issuedAt: '2026-10-16T00:00:00Z' }, MEMBER, new Set());
    expect(b).toMatchObject({ kind: 'anonymous', title: 'Membership (private)', issuer: ORG, claims: ['member', 'age'], status: 'held' });
    expect(JSON.stringify(b)).not.toContain('0000021');
  });

  it('names and accounts read as people expect', () => {
    expect(accountAddress(`eip155:1:${ORG.toUpperCase().replace('0X', '0x')}`)).toBe(ORG);
    expect(humanCredentialType('SocialAccountCredential')).toBe('Social account');
    expect(w3cBadge({ hash: '0x1', type: 'SocialAccountCredential', platform: 'LinkedIn' }).title).toBe('LinkedIn account');
  });
});

import { mergeValidations, receivedBadge } from './credential-badges';
describe('a validated registration', () => {
  const draft = { type: 'ValidatedRegistrationCredential', statement: 'Salt Exchange validated this registration.', validFrom: '2026-12-09T10:00:00Z',
    claims: { name: 'First Responders', registrationNumber: '19871088654', validator: MEMBER, validatorName: 'Vera Vetter', validatedBy: 'Salt Exchange' } };
  const claim = (number: string) => w3cBadge({ hash: '0xc1', type: 'StateRegistrationCredential',
    document: { issuer: `did:pkh:eip155:34348:${ORG}`, validFrom: '2026-12-01T00:00:00Z', credentialSubject: { statement: 'Registered.', claims: { registrationNumber: number } } } });
  it('keeps account memberships out of full reads and web registration checks, even for unsupported profiles', () => {
    const prefix = 'credential.received:organization:';
    for (const profile of ['ap-account-v1', 'ap-sa-v1']) {
      const t = prefix + profile + ':' + D;
      expect(isCredentialRecordType(t)).toBe(false);
      expect(receivedBadge(t, draft, true)).toBeNull();
      expect(organizationMembershipBadge(t)).toEqual({
        id: t, kind: 'account', title: 'Organization membership record', status: 'stored', basis: expect.stringContaining('has not opened'),
      });
    }
    for (const suffix of ['web:' + D, 'ap-account-v1:' + D + ':extra', 'ap-sa-v1:', 'ap-sa-v1:0x' + '0'.repeat(64)]) {
      expect(isCredentialRecordType(prefix + suffix)).toBe(false);
      expect(receivedBadge(prefix + suffix, draft, true)).toBeNull();
      expect(organizationMembershipBadge(prefix + suffix)).toBeNull();
    }
  });
  it('is read as a credential family and names its validator', () => {
    const t = `credential.received:${D}`;
    expect(isCredentialRecordType(t)).toBe(true);
    expect(receivedBadge(t, draft, true)).toMatchObject({ status: 'verified', registrationNumber: '19871088654',
      validation: { validator: MEMBER, validatorName: 'Vera Vetter', by: 'Salt Exchange', at: '2026-12-09T10:00:00Z' } });
    expect(receivedBadge(t, null, 'the issuer signature failed')).toMatchObject({ status: 'unverified' });
  });
  it('is shown on the registration badge with the same number, and alone otherwise', () => {
    const validation = receivedBadge(`credential.received:${D}`, draft, true)!;
    const merged = mergeValidations([claim('19871088654'), validation]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: '0xc1', title: 'State registration', validation: { validatorName: 'Vera Vetter', by: 'Salt Exchange' } });
    const apart = mergeValidations([claim('20001234567'), validation]);
    expect(apart).toHaveLength(2);
    expect(apart[0]!.validation).toBeUndefined();
    const failed = receivedBadge(`credential.received:${D}`, null, 'bad signature')!;
    expect(mergeValidations([claim('19871088654'), failed])).toHaveLength(2);
  });
});
