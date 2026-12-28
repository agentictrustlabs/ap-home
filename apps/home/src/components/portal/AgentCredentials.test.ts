import { expect, it, vi } from 'vitest';
import { accountDigest, accountVerificationMethod, formatDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { inspectCredential, inspectPresentationRequest } from './AgentCredentials.inspect';

const agent = '0x1111111111111111111111111111111111111111' as const;
const chainId = 3432073;
const holder = formatDidPkhEip155({ chainId, address: agent });
const issuer = formatDidPkhEip155({ chainId, address: '0x2222222222222222222222222222222222222222' });
const requester = formatDidPkhEip155({ chainId, address: '0x3333333333333333333333333333333333333333' });
const uuid = () => 'urn:uuid:' + crypto.randomUUID();
const digest = (value: number) => accountDigest({ value });
const agreement = { chainId, profile: 'ap-account-v1' };
const proof = { type: 'ApAccountProofV1', verificationMethod: accountVerificationMethod(issuer),
  proofPurpose: 'assertionMethod', custodyEpoch: 0, proofValue: '0x' + '12'.repeat(65) };
const credential = {
  '@context': ['https://www.w3.org/ns/credentials/v2', 'urn:example:terms'], id: uuid(),
  type: ['VerifiableCredential', 'OrganizationMember'], issuer, validFrom: '2026-01-01T00:00:00Z',
  validUntil: '2027-01-01T00:00:00Z', credentialSubject: { id: holder, member: true, organization: issuer.slice(8) },
  definitionDigest: digest(1), policyDigest: digest(2), agreementDigest: accountDigest(agreement),
  credentialStatus: [
    { id: uuid(), type: 'ApEasRevocationV1', statusPurpose: 'revocation', handle: digest(3) },
    { id: uuid(), type: 'ApAccountSuspensionV1', statusPurpose: 'suspension', handle: digest(4) },
  ], proof,
};
const inspect = (value: unknown, now = Date.parse('2026-06-03T00:00:00Z')) =>
  inspectCredential(typeof value === 'string' ? value : JSON.stringify(value), agent, chainId, now);

it('inspects AP account credentials and bound exports without asserting proof, trust or standing', () => {
  const body = JSON.stringify({ credential, agreement, anchorSalt: digest(5) }, null, 2);
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected network'));
  try {
    expect(inspect(body)).toMatchObject({ body, issuer, subject: holder, hasOpening: true, verification: 'unverified',
      claims: ['member', 'organization'], format: 'ApAccountProofV1' });
    expect(inspect(credential)).toMatchObject({ hasOpening: false, verification: 'unverified' });
    expect(inspect(credential, Date.parse(credential.validUntil)).time).toBe('Expired');
    expect(inspect(credential, Date.parse(credential.validFrom) - 1).time).toBe('Not yet valid');
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it('refuses another account, chain, profile, purpose, malformed signatures and mismatched agreement files', () => {
  const other = { ...credential.credentialSubject, id: requester };
  for (const value of [
    { ...credential, credentialSubject: other }, { ...credential, issuer: holder },
    { ...credential, proof: { ...proof, proofPurpose: 'authentication' } },
    { ...credential, proof: { ...proof, proofValue: '0x1234' } }, { ...credential, proof: undefined },
    { ...credential, proof: { ...proof, verificationMethod: requester + '#blockchainAccountId' } },
    { ...credential, credentialSubject: { ...other, id: holder.replace('pkh', 'sa') } },
    { ...credential, credentialStatus: [] }, { ...credential, validFrom: '2026-02-31T00:00:00Z' },
    { credential, agreement: {}, anchorSalt: digest(7) }, { credential, agreement, anchorSalt: 'abc' },
    { credential, agreement, anchorSalt: digest(7), session: 'do not store' },
    { ...credential, type: ['VerifiablePresentation', 'SomeType'] },
  ]) expect(() => inspect(value)).toThrow();
  expect(() => inspectCredential(JSON.stringify(credential), agent, chainId + 1)).toThrow();
});

it('keeps Smart Agent methods distinct and rejects substitutions', () => {
  const sa = issuer.replace('pkh', 'sa'), subject = holder.replace('pkh', 'sa');
  const c = { ...credential, issuer: sa, credentialSubject: { ...credential.credentialSubject, id: subject },
    proof: { ...proof, type: 'ApSmartAgentProofV1', verificationMethod: sa + '#account' } };
  expect(inspect(c)).toMatchObject({ issuer: sa, subject, verification: 'unverified', format: 'ApSmartAgentProofV1' });
  expect(() => inspect({ ...c, proof })).toThrow();
  expect(() => inspect({ ...c, proof: { ...c.proof, verificationMethod: sa + '#blockchainAccountId' } })).toThrow();
});

const encoded = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
const webIssuer = 'did:web:home.example:a:0x2222222222222222222222222222222222222222';
const token = (change = {}, header = {}) => [
  encoded({ typ: 'vc+jwt', alg: 'ES256', kid: webIssuer + '#k1', ...header }),
  encoded({ '@context': credential['@context'], type: ['VerifiableCredential', 'EstateEmailVerified'], issuer: webIssuer,
    id: uuid(), validFrom: credential.validFrom, validUntil: credential.validUntil,
    holder: holder.slice(8), credentialSubject: { mailboxVerified: true }, ...change }),
  Buffer.alloc(64, 1).toString('base64url'),
].join('.');
it('checks the compact issuer, header and all declared holder bindings without trusting an imported key', () => {
  const compact = token();
  expect(inspect(compact)).toMatchObject({ format: 'vc+jwt', issuer: webIssuer, verification: 'unverified',
    subject: holder.slice(8), claims: ['mailboxVerified'] });
  const id = uuid();
  expect(inspect(token({ id, type: ['VerifiableCredential', 'OpenBadgeCredential'],
    issuer: { id: webIssuer, type: ['Profile'], name: 'Estate' }, iss: webIssuer, jti: id, sub: holder,
    nbf: Date.parse(credential.validFrom)/1000, exp: Date.parse(credential.validUntil)/1000,
    credentialSubject: { id: holder, achievement: {} } })))
    .toMatchObject({ subject: holder });
  for (const wire of [token({ holder: requester.slice(8) }), token({ sub: requester }), token({ issuer: issuer }),
    token({ credentialSubject: { id: requester } }), token({}, { alg: 'none' }), token({}, { typ: 'vp+jwt' }),
    token({}, { jwk: {} }), compact + '=', compact.slice(0, -2)]) expect(() => inspect(wire)).toThrow();
});

it('rejects duplicate keys and malformed or oversized private content', () => {
  const body = JSON.stringify(credential);
  for (const wire of ['{}', 'null', 'bad', body.replace('"issuer":', '"issuer":"other","issuer":'),
    body.replace('"issuer":', '"iss\\u0075er":"other","issuer":'), body.replace('"member":true', '"member":"' + 'ä'.repeat(16400) + '"')])
    expect(() => inspect(wire)).toThrow();
});

it('reviews a short-lived AP request locally and refuses wrong holder, timing, signer and proof purpose', () => {
  const now = 1800000000;
  const request = { type: 'ApPresentationRequestV1', requestId: uuid(), agreementDigest: credential.agreementDigest,
    'verifier': requester, holder, issuer, definitionDigest: digest(1), nonce: digest(2), channelBinding: digest(3),
    queries: [{ id: 'member', fields: ['/credentialSubject/member'] }], purpose: 'workshop', retentionSeconds: 0,
    onwardSharing: false, created: now, expires: now + 90,
    proof: { ...proof, proofPurpose: 'authentication', verificationMethod: accountVerificationMethod(requester) } };
  const review = (over: object) => inspectPresentationRequest(JSON.stringify({ ...request, ...over }), agent, chainId, now);
  expect(review({})).toMatchObject({ requester, issuer, purpose: 'workshop', fields: ['member'], retentionSeconds: 0,
    onwardSharing: false, expires: now + 90 });
  for (const over of [{ holder: requester }, { expires: now }, { created: now + 1 }, { expires: now + 121 },
    { 'verifier': issuer }, { proof: { ...request.proof, proofPurpose: 'assertionMethod' } }, { callback: 'https://example.test' }])
    expect(() => review(over)).toThrow();
  expect(() => inspect(request)).toThrow();
});
