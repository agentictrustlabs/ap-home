import { encodeWebAuthnSignature } from '@agenticprimitives/agent-account';
import { hashToWebAuthnChallenge, normaliseLowS } from '@agenticprimitives/connect-auth/passkey';
import { concatHex, hexToBytes, sha256, toHex, type Hex } from 'viem';

const rand = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

export async function softwarePasskey(iss: string) {
  const hostname = new URL(iss).hostname;
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const x = toHex(point.slice(1,33)), y = toHex(point.slice(33));
  const challenge = rand(), credentialIdDigest = rand();
  const client = { type: 'webauthn.get', challenge: hashToWebAuthnChallenge(challenge), origin: iss, crossOrigin: false };
  async function proof(fields: object = {}, flags = '05', rp = hostname, nonce = challenge) {
    const clientDataJSON = JSON.stringify({ ...client, challenge: hashToWebAuthnChallenge(nonce), ...fields });
    const authenticatorData = concatHex([sha256(toHex(rp)), ('0x' + flags + '00000001') as Hex]);
    const data = concatHex([authenticatorData, sha256(toHex(clientDataJSON))]);
    const bytes = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
      Uint8Array.from(hexToBytes(data))));
    const r = BigInt(toHex(bytes.slice(0,32))), s = normaliseLowS(BigInt(toHex(bytes.slice(32))));
    const signature = encodeWebAuthnSignature({ authenticatorData, clientDataJSON, credentialIdDigest, r, s,
      challengeIndex: BigInt(clientDataJSON.indexOf('"challenge":')), typeIndex: BigInt(clientDataJSON.indexOf('"type":')) });
    return { kind: 'passkey' as const, x, y, challenge:nonce, credentialIdDigest, signature };
  }
  return { proof, freshProof: () => proof({}, '05', hostname, rand()), sign: async (digest: Hex) => (await proof({ challenge: hashToWebAuthnChallenge(digest) })).signature };
}
