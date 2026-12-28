// Spec 470 Draft 9. Check the exact RP/origin and credential that authenticated
// the private sign-in. The pinned account and deployment reader is a separate gate.
import { encodeWebAuthnSignature } from '@agenticprimitives/agent-account';
import { hashToWebAuthnChallenge, P256_N } from '@agenticprimitives/connect-auth/passkey';
import { concatHex, decodeAbiParameters, hexToBytes, parseAbiParameters, sha256, toHex, type Hex } from 'viem';

const assertion = parseAbiParameters(
  '(bytes authenticatorData,string clientDataJSON,uint256 challengeIndex,uint256 typeIndex,uint256 r,uint256 s,bytes32 credentialIdDigest)',
);
type PasskeyProof = {
  kind: 'passkey'; x: Hex; y: Hex; challenge: Hex; credentialIdDigest: Hex; signature: Hex;
};

export async function verifyPrivatePasskey(proof: PasskeyProof, iss: string): Promise<boolean> {
  try {
    const origin = new URL(iss);
    if (origin.origin !== iss || origin.protocol !== 'https:' || proof.kind !== 'passkey' ||
        ![proof.x, proof.y, proof.challenge, proof.credentialIdDigest].every(v => /^0x(?!0{64}$)[a-f0-9]{64}$/.test(v)) ||
        proof.signature.length > 4098 || !/^0x01(?:[0-9a-f]{2})+$/.test(proof.signature)) return false;
    const [a] = decodeAbiParameters(assertion, `0x${proof.signature.slice(4)}`);
    if (encodeWebAuthnSignature(a) !== proof.signature || a.credentialIdDigest !== proof.credentialIdDigest ||
        a.r <= 0n || a.r >= P256_N || a.s <= 0n || a.s > P256_N / 2n) return false;

    const auth = hexToBytes(a.authenticatorData);
    if (auth.length < 37 || (auth[32]! & 5) !== 5 ||
        toHex(auth.slice(0, 32)) !== sha256(toHex(origin.hostname))) return false;
    const data = JSON.parse(a.clientDataJSON);
    const challenge = hashToWebAuthnChallenge(proof.challenge);
    if (!data || data.type !== 'webauthn.get' || data.origin !== iss || data.challenge !== challenge ||
        (data.crossOrigin !== undefined && data.crossOrigin !== false) || data.topOrigin !== undefined ||
        JSON.stringify(data) !== a.clientDataJSON) return false;
    // The contract checks byte indexes. Require the exact challenge and type at those offsets.
    const client = new TextEncoder().encode(a.clientDataJSON);
    const at = (index: bigint, text: string) => index >= 0n && index < BigInt(client.length) &&
      new TextDecoder().decode(client.slice(Number(index), Number(index) + text.length)) === text;
    if (!at(a.typeIndex, '"type":"webauthn.get"') || !at(a.challengeIndex, '"challenge":"' + challenge + '"')) return false;
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(hexToBytes(concatHex(['0x04', proof.x, proof.y]))),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const signature = concatHex([toHex(a.r, { size: 32 }), toHex(a.s, { size: 32 })]);
    const bytes = concatHex([a.authenticatorData, sha256(client)]);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Uint8Array.from(hexToBytes(signature)),
      Uint8Array.from(hexToBytes(bytes)));
  } catch { return false; }
}
