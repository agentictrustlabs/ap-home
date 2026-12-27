// THE ISSUER'S SEAMS — spec 444 W3. What `credential.issue` needs from this deployment, built from its environment:
//   · the key service's ISSUING key (purpose `issuer-key:`, P-256), signing `ES256_ISSUE_SHA256` only — faithkms W2;
//   · an independent release service approves the complete order and returns
//     the exact signing input and short-lived authorization for that input.
//   · the digests the issuer and holder compute the same way (`credentialDigestOf`, Ring 0 estate-projection).
// Absent configuration ⇒ no issuer on this estate, and the act says so. Nothing here decides who may issue: the mandate
// and the organization's records do (credential-issue.ts).
import { createAkcsEs256Signer, p256JwkThumbprint, type AkcsEs256Signer } from '@agenticprimitives/key-custody';
import { externalIssuance, type EvidenceEnv } from './evidence/client.js';
import { credentialDigestOf } from '@agenticprimitives/estate-projection';
import { agenticKmsConfig, isAgenticKms, type AkcsEnv } from './akcs.js';
import type { CredentialIssueDeps } from './credential-issue.js';

export type CredentialIssuerEnv = AkcsEnv & EvidenceEnv & {
  AKCS_CREDENTIAL_ISSUE_TOKEN?: string;
  AKCS_ISSUER_TOKEN?: string;
  AKCS_HOLDER_TOKEN?: string;
};

export function credentialIssuerDeps(env: CredentialIssuerEnv): Pick<CredentialIssueDeps, 'issuingSign' | 'issuerPublicJwk' | 'prepareIssuance' | 'credentialDigestOf' | 'thumbprintOf'> | null {
  const prepareIssuance = externalIssuance(env);
  const token = env.AKCS_CREDENTIAL_ISSUE_TOKEN?.trim();
  if (!isAgenticKms(env) || !prepareIssuance || !env.AKCS_BASE_URL?.trim() || !token ||
      [env.AKCS_TOKEN, env.AKCS_ISSUER_TOKEN, env.AKCS_HOLDER_TOKEN].some(other => token === other?.trim())) return null;
  // One signer per issuing key: its public key is read from the service once and every answer is checked against it.
  const signers = new Map<string, Promise<AkcsEs256Signer>>();
  const signerFor = (keyId: string): Promise<AkcsEs256Signer> => {
    let s = signers.get(keyId);
    if (!s) {
      s = createAkcsEs256Signer(agenticKmsConfig({ ...env, AKCS_TOKEN: token }), { keyId, signingPurpose: 'ES256_ISSUE_SHA256' });
      s.catch(() => signers.delete(keyId));
      signers.set(keyId, s);
    }
    return s;
  };
  return {
    issuingSign: async (akcsKeyId, message, evidence) => (await signerFor(akcsKeyId)).sign(message, evidence),
    issuerPublicJwk: async (akcsKeyId) => (await signerFor(akcsKeyId)).publicJwk() as unknown as Record<string, unknown>,
    prepareIssuance,
    credentialDigestOf: async (jwt) => credentialDigestOf(jwt),
    thumbprintOf: (jwk) => p256JwkThumbprint(jwk),
  };
}

/**
 * The dependencies for the ESTATE's own credential types (Ring 0 spec 465 §6.2.3), by the installation.
 *
 * Where the estate authority is bound (`ESTATE_CREDENTIAL_EVIDENCE`), the authority's answer is the issuing
 * signature itself: the estate station on the operator's host asked the key service. This Worker then needs no
 * issuing caller, and has none for the estate's keys. `issuingSign` exists only to refuse: an answer that asks this
 * Worker to sign is not that authority's answer.
 *
 * Where it is not bound, nothing changes: `credentialIssuerDeps`, or null.
 */
export function estateBadgeDeps(env: CredentialIssuerEnv): Pick<CredentialIssueDeps, 'issuingSign' | 'prepareIssuance'> | null {
  if (!env.ESTATE_CREDENTIAL_EVIDENCE) return credentialIssuerDeps(env);
  const prepareIssuance = externalIssuance(env);
  if (!prepareIssuance) return null;
  return { prepareIssuance, issuingSign: async () => { throw Error('estate_badge_evidence'); } };
}
