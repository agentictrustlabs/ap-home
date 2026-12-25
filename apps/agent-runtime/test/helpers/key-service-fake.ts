// A stand-in for the estate's key service, for the issuance tests. It models only the rules the issuance chain
// depends on, as the key service's own source states them (read 2026-12-25):
//
//   a caller may use a key only when the key's purpose is among the caller's allowed purposes, and may ask only for
//     a signing purpose among its allowed signing purposes (akcs-auth binding.rs);
//   a P-256 key whose purpose starts `issuer-key:` signs only for issuance (or status), and an issuance signature
//     needs an evidence token (akcs-api routes/keys.rs);
//   the evidence token is verified with the deployment's one evidence verifier: signature, issuer, audience and
//     expiry (akcs-auth jwt.rs); and it must carry `digest` equal to the digest being signed, `issuer_key_id` equal
//     to the key's purpose exactly, and a non-empty `credential_type` that is not a status list's
//     (akcs-auth evidence.rs `require_issuance_evidence`).
//
// It is not the key service. A test that passes here shows the chain asks for the right thing, not that a
// deployment's caller bindings are the ones written here.
import { createHash } from 'node:crypto';
import type { Hex } from 'viem';
import { LocalEs256Signer, verifyEs256 } from '@agenticprimitives/key-custody';

export interface KeyServiceCaller { purposes: string[]; signing: string[] }
type P256Key = { curve: 'P-256'; purpose: string; signer: ReturnType<typeof LocalEs256Signer.generate> };
type SecpKey = { curve: 'secp256k1'; purpose: string; sign(digest: Hex): Promise<Hex> };

export function keyServiceFake(input: {
  now(): number;
  evidence: { issuer: string; audience: string; publicJwk: Parameters<typeof verifyEs256>[0] };
  callers: Record<string, KeyServiceCaller>;
  keys: Record<string, P256Key | SecpKey>;
}) {
  const refuse = (reason: string): never => { throw Error('key_service_refused:' + reason); };
  const permitted = (callerId: string, keyId: string, signingPurpose: string) => {
    const caller = input.callers[callerId], key = input.keys[keyId];
    if (!caller || !key) return refuse('unknown');
    if (!caller.purposes.includes(key.purpose)) return refuse('key_purpose');
    if (!caller.signing.includes(signingPurpose)) return refuse('signing_purpose');
    return key;
  };
  return {
    /** An issuance signature over `bytes` with a P-256 issuing key, under an evidence token. */
    async issue(callerId: string, keyId: string, bytes: Uint8Array, evidenceToken?: string): Promise<Uint8Array> {
      const key = permitted(callerId, keyId, 'ES256_ISSUE_SHA256');
      if (key.curve !== 'P-256' || !key.purpose.startsWith('issuer-key:')) return refuse('key_kind');
      if (!evidenceToken) return refuse('evidence_required');
      const parts = evidenceToken.split('.');
      if (parts.length !== 3 || !verifyEs256(input.evidence.publicJwk, new TextEncoder().encode(parts[0] + '.' + parts[1]), Buffer.from(parts[2]!, 'base64url')))
        return refuse('evidence_signature');
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as Record<string, unknown>;
      if (claims.iss !== input.evidence.issuer || claims.aud !== input.evidence.audience || typeof claims.sub !== 'string' ||
          typeof claims.exp !== 'number' || claims.exp <= input.now()) return refuse('evidence_claims');
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (typeof claims.digest !== 'string' || claims.digest.toLowerCase().replace(/^0x/, '') !== digest) return refuse('evidence_digest');
      if (claims.issuer_key_id !== key.purpose) return refuse('evidence_issuer_key');
      if (typeof claims.credential_type !== 'string' || !claims.credential_type || claims.credential_type.length > 128 ||
          /StatusList/i.test(claims.credential_type)) return refuse('evidence_credential_type');
      return key.signer.sign(bytes);
    },
    /** A secp256k1 signature over a 32-byte EIP-712 digest. */
    async eip712(callerId: string, keyId: string, digest: Hex): Promise<Hex> {
      const key = permitted(callerId, keyId, 'EIP712');
      if (key.curve !== 'secp256k1') return refuse('key_kind');
      return key.sign(digest);
    },
  };
}
