// Audit 2026-12-02 H-14 (P6-1) — /consent-sign signs only a consent the Home builds from fields it shows.
import { describe, it, expect } from 'vitest';
import { hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { jointConsentDigest, parseConsentRequest } from './consent';

const P1 = '0x1111111111111111111111111111111111111111';
const P2 = '0x2222222222222222222222222222222222222222';
const REG = '0x5555555555555555555555555555555555555555';
const deps = {
  chainId: 34348, registry: REG as `0x${string}`,
  appFor: (id: string) => (id === 'jp' ? { name: 'JP Adopt', redirect_uris: ['https://jp.example/cb'] } : null),
  returnAllowed: (u: string) => u.startsWith('https://jp.example/'),
};
const base = `https://home.test/consent-sign?app=jp&return=${encodeURIComponent('https://jp.example/done')}&state=s&party=${P1}&party1=${P1}&party2=${P2}&agreement=0x${'33'.repeat(32)}&credential=0x${'44'.repeat(32)}`;

describe('the consent digest is the AttestationRegistry\'s (audit H-14)', () => {
  it('matches @agenticprimitives/attestations jointConsentDigest (Ring-0 vector)', () => {
    expect(jointConsentDigest({ party1: P1, party2: P2, agreementCommitment: `0x${'33'.repeat(32)}`, credentialHash: `0x${'44'.repeat(32)}`, chainId: 34348, verifyingContract: REG }))
      .toBe('0x8389538c5830de438070de11503fb9a39f997412bb137c969864dd8a40467dd7');
  });
});

describe('/consent-sign request parsing (audit H-14)', () => {
  it('refuses a request that carries a raw digest — the P6-1 oracle', () => {
    const victimRootDelegation = hashDelegation({ delegator: P1, delegate: P2, authority: ROOT_AUTHORITY, caveats: [], salt: 1n, signature: '0x' } as never, 34348, REG);
    const r = parseConsentRequest(`${base}&digest=${victimRootDelegation}&label=${encodeURIComponent('I agree to the guidelines')}`, deps);
    expect(r.ok).toBe(false);
  });
  it('computes the digest itself from the fields it shows, with chain and registry from the deployment', () => {
    const r = parseConsentRequest(`${base}&label=${encodeURIComponent('Adoption of record 7')}`, deps);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.request.digest).toBe(jointConsentDigest(r.request.fields));
      expect(r.request.fields.verifyingContract).toBe(REG);
      expect(r.request.fields.chainId).toBe(34348);
      expect(r.request.appDescription).toBe('Adoption of record 7');
    }
  });
  it('refuses a signing party that is not one of the two, an unregistered app and a foreign return', () => {
    expect(parseConsentRequest(base.replace(`party=${P1}`, `party=0x${'77'.repeat(20)}`), deps).ok).toBe(false);
    expect(parseConsentRequest(base.replace('app=jp', 'app=evil'), deps).ok).toBe(false);
    expect(parseConsentRequest(base.replace(encodeURIComponent('https://jp.example/done'), encodeURIComponent('https://evil.example/')), deps).ok).toBe(false);
  });
  it('refuses on an estate with no attestation registry', () => {
    expect(parseConsentRequest(base, { ...deps, registry: `0x${'0'.repeat(40)}` as `0x${string}` }).ok).toBe(false);
  });
});
