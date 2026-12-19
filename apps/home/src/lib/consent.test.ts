// Audit 2026-12-02 H-14 (P6-1) — /consent-sign signs only a consent the Home builds from fields it shows.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConsentDetails } from '../components/portal/ConsentDetails';
import { hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { consentExpired, jointConsentDigest, jointIssuerDigest, parseConsentRequest } from './consent';

const P1 = '0x1111111111111111111111111111111111111111';
const P2 = '0x2222222222222222222222222222222222222222';
const REG = '0x5555555555555555555555555555555555555555';
const deps = {
  chainId: 34348, registry: REG as `0x${string}`,
  appFor: (id: string) => (id === 'jp' ? { name: 'JP Adopt', redirect_uris: ['https://jp.example/cb'] } : null),
  returnAllowed: (u: string) => u.startsWith('https://jp.example/'),
  now: () => 1_800_000_000,
};
const ISSUER = '0x6666666666666666666666666666666666666666';
// An UPDATED relying app: the agreement's fields AND the assertion it is for (issuer, schema, type, expiry).
const assertion = `&issuer=${ISSUER}&schema=0x${'a1'.repeat(32)}&type=0x${'b2'.repeat(32)}&expires=${1_800_000_000 + 600}`;
const base = `https://home.test/consent-sign?app=jp&return=${encodeURIComponent('https://jp.example/done')}&state=s&party=${P1}&party1=${P1}&party2=${P2}&agreement=0x${'33'.repeat(32)}&credential=0x${'44'.repeat(32)}${assertion}`;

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

describe('the consent names the assertion it is for (audit H-14 review)', () => {
  it('the issuer-assertion digest is the registry\'s (Ring-0 vector, @agenticprimitives/attestations alpha.44)', () => {
    expect(jointIssuerDigest(
      { party1: P1, party2: P2, agreementCommitment: `0x${'33'.repeat(32)}`, credentialHash: `0x${'44'.repeat(32)}`, chainId: 34348, verifyingContract: REG },
      { issuer: ISSUER, schemaId: `0x${'a1'.repeat(32)}`, credentialType: `0x${'b2'.repeat(32)}`, statusList: `0x${'0'.repeat(64)}`, relyingApp: 'jp', expiresAt: 0 },
    )).toBe('0xab29dbb951590b76086b0e427c25ac9f56322620f6d23e22ea64289ed00dab98');
  });
  it('a structured request from an updated relying app parses, shows its assertion, and computes both digests here', () => {
    const r = parseConsentRequest(base, deps);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.request.assertion).toMatchObject({ issuer: ISSUER, relyingApp: 'jp', expiresAt: 1_800_000_600 });
      expect(r.request.issuerDigest).toBe(jointIssuerDigest(r.request.fields, r.request.assertion));
      expect(consentExpired(r.request, 1_800_000_000)).toBe(false);
      expect(consentExpired(r.request, 1_800_000_600)).toBe(true);
    }
  });
  it('refuses a request that does not name its issuer, schema, type or expiry', () => {
    for (const k of ['issuer', 'schema', 'type', 'expires']) {
      const u = new URL(base); u.searchParams.delete(k);
      expect(parseConsentRequest(u.href, deps).ok).toBe(false);
    }
  });
  it('refuses an expired request and one that would stay open for more than a year', () => {
    const u = new URL(base); u.searchParams.set('expires', String(1_800_000_000));
    expect(parseConsentRequest(u.href, deps).ok).toBe(false);
    u.searchParams.set('expires', String(1_800_000_000 + 400 * 86400));
    expect(parseConsentRequest(u.href, deps).ok).toBe(false);
  });
  it('a different issuer is a different assertion — the digest returned to the app says which one the person saw', () => {
    const a = parseConsentRequest(base, deps);
    const b = parseConsentRequest(base.replace(ISSUER, '0x7777777777777777777777777777777777777777'), deps);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.request.digest).toBe(b.request.digest); // the registry's consent does not cover the issuer (waits on the contract)
      expect(a.request.issuerDigest).not.toBe(b.request.issuerDigest);
    }
  });
});

describe('review through signature and callback (audit H-14)', () => {
  const signature = '0x1234' as const;
  function review(href = base, now = deps.now) {
    const result = parseConsentRequest(href, { ...deps, now });
    if (!result.ok) throw new Error(result.error);
    return result.request;
  }

  it('sends the selected party and displayed registry digest to the credential and returns that same consent', async () => {
    const href = base.replace('party=' + P1, 'party=' + P2) + '&status=0x' + '95'.repeat(32) + '&label=Description';
    const request = review(href);
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.fields)).toBe(true);
    expect(Object.isFrozen(request.assertion)).toBe(true);
    const [covered, context] = renderToStaticMarkup(createElement(ConsentDetails, { request }))
      .split('Additional details outside your signature');
    for (const field of Object.values(request.fields)) expect(covered).toContain(String(field));
    expect(covered).toContain(P2 + ' — signing here');
    for (const field of [ISSUER, request.assertion.statusList, request.assertion.schemaId, request.assertion.credentialType,
      request.issuerDigest, request.appLabel, 'Description']) {
      expect(context).toContain(field);
      expect(covered).not.toContain(field);
    }
    const signed: string[] = [];
    const result = await request.signAndReturn(() => href, async (party) => {
      expect(party).toBe(P2);
      return async (digest) => { signed.push(digest); return signature; };
    });
    const callback = new URL(result);
    expect(callback.origin + callback.pathname).toBe('https://jp.example/done');
    expect(signed).toEqual(['0x8389538c5830de438070de11503fb9a39f997412bb137c969864dd8a40467dd7']);
    expect(covered).toContain(signed[0]);
    expect(Object.fromEntries(callback.searchParams)).toEqual({
      consent_state: request.state, consent_party: P2, consent_digest: signed[0],
      consent_sig: signature, consent_issuer_digest: jointIssuerDigest(request.fields, request.assertion),
    });
  });

  it('rejects ambiguous requests and supplied digest variants', () => {
    for (const suffix of ['&party=' + P2, '&state=x', '&Digest=0xab', '&%64igest=']) {
      expect(parseConsentRequest(base + suffix, deps).ok).toBe(false);
    }
  });

  it('requires a fresh review if the URL changes, including unsigned context and callback fields', async () => {
    const request = review();
    let prompted = false;
    for (const key of ['party', 'party1', 'party2', 'agreement', 'credential', 'issuer', 'schema', 'type',
      'expires', 'status', 'label', 'app', 'state', 'return', 'digest']) {
      const changed = new URL(base);
      changed.searchParams.set(key, 'changed');
      await expect(request.signAndReturn(() => changed.href, async () => {
        prompted = true;
        return async () => signature;
      })).rejects.toThrow(/changed/);
    }
    expect(prompted).toBe(false);
  });

  it('rechecks expiry before selecting the credential, before signing and before returning', async () => {
    for (const expiryStage of [0, 1, 2]) {
      let stage = -1;
      const request = review(base, () => deps.now() + (stage === expiryStage ? 600 : 0));
      stage = 0;
      await expect(request.signAndReturn(() => base, async () => {
        stage = 1;
        return async () => { stage = 2; return signature; };
      })).rejects.toThrow(/expired/);
      expect(stage).toBe(expiryStage);
    }
  });

  it('withholds the callback if the issuer changes during the credential prompt', async () => {
    let current = base;
    await expect(review().signAndReturn(() => current, async () => async () => {
      current = base.replace(ISSUER, P2);
      return signature;
    })).rejects.toThrow(/changed/);
  });
});
