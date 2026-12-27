// What the person signs for a credential request is worked out from what she is shown (Ring 0 spec 467 §4).
import { describe, expect, it } from 'vitest';
import { approvalDocuments, shownCredentials, verifierHost, type CredentialAsk } from './credential-requests';

const jwt = (c: object) => `e30.${Buffer.from(JSON.stringify(c)).toString('base64url')}.c2ln`;
const ask = (over: Partial<CredentialAsk['request']> = {}, credentials: Record<string, string> = { member: jwt({ exp: 1_900_000_000 }), name: jwt({ credentialSubject: { name: 'ann.me' }, validUntil: '2030-01-02T00:00:00Z' }) }): CredentialAsk => ({
  id: 'r', host: 'v.example', credentials, missing: [], request: { clientId: 'decentralized_identifier:did:web:v.example', nonce: 'n'.repeat(43), responseUri: 'https://v.example/p/1/answer', expiresAt: 2e9,
    asked: [{ id: 'member', typeId: 'urn:ap:EstateMembership' }, { id: 'name', typeId: 'https://names.example/credentials/NameRegistered/1' }], ...over } });
const key = { kty: 'EC', crv: 'P-256', x: 'VrNZz6lAdvJUNLNDAdfGlJUBaGU50Bh8jJFodCPUuR4', y: 'LIPcal-NtMA2KzRv00zZHk4wnEZlSfbUmLfhSLLDW2k' } as const;
const docs = (a: CredentialAsk) => approvalDocuments({ owner: `0x${'A'.repeat(40)}`, asks: { actor: `0x${'9'.repeat(40)}`, publicKeyJwk: key }, ask: a, home: 'https://home.example', epoch: 2, now: 1_800_000_000, salt: 5n });

describe('a credential request in the Home', () => {
  it('says what each credential is in plain words', () => {
    expect(shownCredentials(ask({}, { name: ask().credentials.name! }))).toEqual([
      { typeId: 'urn:ap:EstateMembership', title: 'Estate Member', detail: null, expires: null, held: false },
      { typeId: 'https://names.example/credentials/NameRegistered/1', title: 'Name Registered', detail: 'ann.me', expires: 'January 2, 2030', held: true }]);
  });
  it('shows only an address the request proves, and only when the answer goes there', () => {
    expect(verifierHost(ask())).toBe('v.example');
    for (const bad of [{ clientId: 'decentralized_identifier:did:web:w.example' }, { clientId: 'https://v.example' }, { responseUri: 'https://w.example/a' }, { responseUri: 'http://v.example/a' }, { responseUri: 'x' }]) expect(verifierHost(ask(bad))).toBeNull();
  });
  it('signs another document for another verifier, request or credential, and none of them for the key statement', async () => {
    const base = await docs(ask());
    expect(base.binding).toMatchObject({ scope: 'holder', clientId: 'https://home.example', custodyEpoch: 2, notAfter: 1_800_000_300 });
    expect((await docs(ask())).approvalDigest).toBe(base.approvalDigest);
    for (const other of [ask({ clientId: 'decentralized_identifier:did:web:w.example' }), ask({ nonce: 'm'.repeat(43) }), ask({ responseUri: 'https://v.example/p/2/answer' }), ask({}, { ...ask().credentials, member: jwt({ exp: 1 }) })]) {
      const d = await docs(other);
      expect(d.approvalDigest).not.toBe(base.approvalDigest);
      expect(d.bindingDigest).toBe(base.bindingDigest);
    }
  });
});
