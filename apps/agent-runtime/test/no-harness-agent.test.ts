// An estate with no harness agent says so in a code its screens can act on (profile-harness.ts), and only to a signed-in person.
import { fixturePasskey, installPasskeyRpc } from './stubs/passkey-custody.js';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { NO_HARNESS_AGENT } from '@ap-home/shared';
import app from '../src/index.js';
import { markInWorker } from '../src/internal-marker.js';

const ISS = 'https://home.example.test', AUD = 'demo-sso', CHAIN = 84532, PERSON = '0x' + 'c3'.repeat(20), MARKER = 'marker-for-tests-0123456789abcdef';
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let jwks: unknown, signer: CryptoKey;
async function mint() {
  const enc = new TextEncoder(), now = Math.floor(Date.now() / 1000);
  const part = (x: unknown) => b64url(enc.encode(JSON.stringify(x)));
  const si = part({ alg: 'ES256', kid: 'k1', typ: 'agent-session+jwt' }) + '.' + part({ iss: ISS, aud: AUD, sub: 'eip155:' + CHAIN + ':' + PERSON, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: fixturePasskey(PERSON), assurance: 'onchain-confirmed' } });
  return si + '.' + b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, enc.encode(si))));
}
const real = globalThis.fetch;
beforeAll(async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }] };
  signer = kp.privateKey;
});
beforeEach(() => {
  globalThis.fetch = (async () => new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  installPasskeyRpc(CHAIN, [PERSON]);
});
afterEach(() => { globalThis.fetch = real; });
const ask = async (session: string, over: Record<string, unknown> = {}) => {
  const r = await app.fetch(markInWorker(new Request('https://a2a.example.test/harness/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ap-internal': MARKER }, body: JSON.stringify({ session, addressee: PERSON, message: 'update my profile' }) })), { CHAIN_ID: String(CHAIN), RPC_URL: 'https://rpc.example.test', BROKER_ISS: ISS, BROKER_JWKS_URL: ISS + '/.well-known/jwks.json', DEMO_SSO_AUD: AUD, A2A_INTERNAL_MARKER: MARKER, ...over } as never);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

it('a signed-in person is told, with the code', async () => {
  expect(await ask(await mint())).toEqual({ status: 503, body: { ok: false, code: NO_HARNESS_AGENT, error: 'HARNESS_AGENT_SA not configured' } });
});
it('someone who is not signed in gets the sign-in refusal, without the code', async () => {
  const r = await ask('not-a-session');
  expect(r.status).toBe(401);
  expect(r.body).not.toHaveProperty('code');
});
