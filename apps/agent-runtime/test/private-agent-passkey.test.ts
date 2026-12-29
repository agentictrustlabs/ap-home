import { it, expect } from 'vitest';
import { encodeWebAuthnSignature } from '@agenticprimitives/agent-account';
import { hashToWebAuthnChallenge, normaliseLowS } from '@agenticprimitives/connect-auth/passkey';
import { concatHex, hexToBytes, sha256, toHex, type Hex } from 'viem';
import { verifyPrivatePasskey } from '../src/private-agent-passkey.js';

const hostname = 'home.example.test', iss = 'https://' + hostname;
const rand = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

async function fixture() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const x = toHex(point.slice(1,33)), y = toHex(point.slice(33));
  const challenge = rand(), credentialIdDigest = rand();
  const client = { type: 'webauthn.get', challenge: hashToWebAuthnChallenge(challenge), origin: iss, crossOrigin: false };
  async function proof(fields: object = {}, flags = '05', rp = hostname) {
    const clientDataJSON = JSON.stringify({ ...client, ...fields });
    const authenticatorData = concatHex([sha256(toHex(rp)), ('0x' + flags + '00000001') as Hex]);
    const data = concatHex([authenticatorData, sha256(toHex(clientDataJSON))]);
    const bytes = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
      Uint8Array.from(hexToBytes(data))));
    const r = BigInt(toHex(bytes.slice(0,32))), s = normaliseLowS(BigInt(toHex(bytes.slice(32))));
    const signature = encodeWebAuthnSignature({ authenticatorData, clientDataJSON, credentialIdDigest, r, s,
      challengeIndex: BigInt(clientDataJSON.indexOf('"challenge":')), typeIndex: BigInt(clientDataJSON.indexOf('"type":')) });
    return { kind: 'passkey' as const, x, y, challenge, credentialIdDigest, signature };
  }
  return proof;
}

it('requires an authentic canonical WebAuthn proof for the correct issuer, RP, challenge and key', async () => {
  const sign = await fixture(), ok = await sign();
  expect(await verifyPrivatePasskey(ok, iss)).toBe(true);
  for (const bad of [
    { ...ok, x: rand() }, { ...ok, challenge: rand() }, { ...ok, credentialIdDigest: rand() },
    { ...ok, signature: (ok.signature + '00') as Hex }, { ...ok, signature:'0x03' as Hex },
    await sign({ origin: 'https://other.example.test' }), await sign({ crossOrigin: true }),
    await sign({ topOrigin: iss }), await sign({ type: 'webauthn.create' }),
    await sign({}, '01'), await sign({}, '04'), await sign({}, '05', 'example.test'),
  ]) expect(await verifyPrivatePasskey(bad, iss)).toBe(false);
});
