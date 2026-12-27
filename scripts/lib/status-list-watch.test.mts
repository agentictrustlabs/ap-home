import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain JavaScript, so the watch runs without an install
import { checkStatusList, didDocumentUrl } from './status-list-watch.mjs';

const issuer = 'did:web:issuer.example:a:0xabc';
const url = 'https://issuer.example/status/k/revocation/0';
const now = Date.parse('2026-12-27T12:00:00Z');
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const kid = `${issuer}#k`;

async function run(change: { list?: object; document?: object; tamper?: boolean; status?: number } = {}) {
  const list = { id: url, issuer, validFrom: '2026-12-27T11:30:00Z', validUntil: '2026-12-29T11:30:00Z',
    credentialSubject: { statusPurpose: 'revocation' }, ...change.list };
  const body = `${b64({ alg: 'ES256', kid })}.${b64(list)}`;
  const signature = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, Buffer.from(body)));
  if (change.tamper) signature[5]! ^= 1;
  const document = { id: issuer, verificationMethod: [{ id: kid, publicKeyJwk }], assertionMethod: [kid], ...change.document };
  const get = async (target: string) => new Response(
    target === url ? `${body}.${signature.toString('base64url')}` : JSON.stringify(document), { status: change.status ?? 200 });
  return checkStatusList({ url, issuer, purpose: 'revocation', maxAgeMinutes: 180, minHoursLeft: 24, now, get });
}

test('a fresh, signed list passes', async () => {
  assert.deepEqual(await run(), { url, problem: null, ageMinutes: 30, hoursLeft: 47.5 });
});

for (const [name, change, problem] of [
  ['publication stopped', { list: { validFrom: '2026-12-27T08:00:00Z' } }, 'publication_stopped'],
  ['close to expiry', { list: { validUntil: '2026-12-27T20:00:00Z' } }, 'expires_soon'],
  ['expired', { list: { validUntil: '2026-12-27T11:59:00Z' } }, 'expired'],
  ['no dates', { list: { validFrom: undefined } }, 'no_dates'],
  ['changed signature', { tamper: true }, 'bad_signature'],
  ['key withdrawn', { document: { assertionMethod: [] } }, 'key_not_listed'],
  ['another issuer', { list: { issuer: 'did:web:other.example' } }, 'wrong_issuer'],
  ['the other list', { list: { credentialSubject: { statusPurpose: 'suspension' } } }, 'wrong_list'],
  ['site down', { status: 503 }, 'unreadable: http_503'],
] as const) {
  test(`${name} is reported`, async () => assert.equal((await run(change)).problem, problem));
}

test('DID document addresses', () => {
  assert.equal(didDocumentUrl(issuer), 'https://issuer.example/a/0xabc/did.json');
  assert.equal(didDocumentUrl('did:web:issuer.example'), 'https://issuer.example/.well-known/did.json');
});
