import { expect, it } from 'vitest';
import { PERSON_HOMES, faithnetTerms, personHomeAt, personHomeOf, personProfileGrant, personProfileTerms, reservedRequest, reservedRequestDigest, reservedTerms } from '@ap-home/shared/person-access';
import { estateCredentialType } from '../src/estate-credential-types.js';
import { privateSettings } from '../src/private-agent-ap1.js';
import { pinnedEpoch } from '../src/private-agent-reader.js';

const h = (c: string) => '0x' + c.repeat(64), owner = '0x' + '12'.repeat(20);
const request = (home: typeof PERSON_HOMES[number]) => ({ ...home, owner, sessionId: h('1'), enrollment: h('2'), initializationDigest: h('3'), nonce: h('4'),
  created: 1000, expires: 1300, method: 'email', controller: null });
const grant = (home: typeof PERSON_HOMES[number]) => ({ ...personProfileTerms, delegate: home.issuer, operations: ['record.get', 'record.put'], owner, iss: home.iss, chainId: home.chainId,
  enrollment: h('2'), sessionId: h('1'), nonce: h('4'), created: 1000, expires: 1900, method: 'email', controller: null, kmsKeyRef: 'akcs:vault-kek:' + owner });

it('gives each Home its own account settings, chain pins and before-deployment policy', () => {
  for (const home of PERSON_HOMES) {
    expect(privateSettings(home.estate)).toMatchObject({ issuer: home.iss, chainId: home.chainId });
    expect(pinnedEpoch(home.chainId)).toBeTruthy();
    expect(estateCredentialType('reserved').profile(home.iss).pins).toEqual({ definitionDigest: home.definitionDigest, policyDigest: home.policyDigest });
    expect(personHomeOf({ ESTATE_ID: home.estate, CHAIN_ID: String(home.chainId) })).toBe(home);
  }
  expect(personHomeOf({ ESTATE_ID: 'faithnet', CHAIN_ID: String(reservedTerms.chainId) })).toBeNull();
  expect(personHomeAt(faithnetTerms.iss, reservedTerms.chainId)).toBeNull();
  expect(() => estateCredentialType('reserved').profile('https://other.example')).toThrow('reserved_member_scope');
});

it('never takes one Home\'s issuer, policy, definition or address for another\'s', () => {
  const [a, b] = [reservedTerms, faithnetTerms];
  expect(reservedRequestDigest(reservedRequest.parse(request(a)))).not.toBe(reservedRequestDigest(reservedRequest.parse(request(b))));
  for (const key of Object.keys(a) as (keyof typeof a)[]) expect(reservedRequest.safeParse({ ...request(b), [key]: a[key] }).success, key).toBe(false);
  expect(personProfileGrant.safeParse(grant(a)).success).toBe(true);
  expect(personProfileGrant.safeParse(grant(b)).success).toBe(true);
  expect(personProfileGrant.safeParse({ ...grant(b), delegate: a.issuer }).success).toBe(false);
  expect(personProfileGrant.safeParse({ ...grant(b), iss: 'https://other.example' }).success).toBe(false);
});
