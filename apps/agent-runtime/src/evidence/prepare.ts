// Only the external authority assembles the bytes it attests. Workloads
// cannot ask for a status list signature or submit an opaque digest.
import { issueOpenAcCredential } from '@agenticprimitives/privacy-credentials-openac/issuer';
import { issueSdJwt } from '@agenticprimitives/privacy-credentials';
import { sha256 } from 'viem';
import { issueVcJwt, VC_JOSE_SUITE, type VcJwtIssuanceEvidenceClaims } from '@agenticprimitives/verifiable-credentials';
import type { checkEstateBadge } from './estate-badge.js';
import { estateCredentialTypeById } from '../estate-credential-types.js';
import type { IssueOrder, PreparedIssue } from './client.js';

export type IssueClaims = {
  digest: string; issuer_key_id: string; credential_type: string;
  suite?: typeof VC_JOSE_SUITE; credential_digest?: string;
};
export async function prepareApprovedIssue(
  order: IssueOrder, time: number,
  mint: (subject: string, claims: IssueClaims) => Promise<string>,
  badge?: ReturnType<typeof checkEstateBadge>,
): Promise<PreparedIssue> {
  let input = '';
  const capture = (bytes: Uint8Array) => { input = new TextDecoder('utf-8', { fatal: true }).decode(bytes); };
  let disclosures: string[];
  if (order.kind === 'estate-membership') {
    // The row of the estate's table this order names: it says which credential type the signature evidence carries.
    const row = estateCredentialTypeById(order.credentialType, order.profile);
    if (!row || !badge || time >= badge.expiresAt || badge.facet.keyId !== order.keyId ||
        badge.facet.subjectAgent !== order.subject) throw Error('invalid_issue');
    // Stop at the Core signer boundary. Only AKCS ever signs this input.
    const prepared = Error('prepared');
    let evidence: VcJwtIssuanceEvidenceClaims | undefined;
    try {
      await issueVcJwt(badge.credential, {
        facet: badge.facet,
        evidence: async claims => { evidence = claims; return { audience: order.keyId, evidenceToken: '' }; },
        signer: { alg: 'ES256', async sign(bytes) { capture(bytes); throw prepared; } },
      });
    } catch (err) {
      if (err !== prepared) throw err;
    }
    if (!input || !evidence || evidence.digest !== sha256(new TextEncoder().encode(input)) ||
        evidence.credential_digest !== badge.credentialDigest || evidence.issuer_key_id !== order.keyId ||
        evidence.credential_type !== row.signedType || evidence.suite !== VC_JOSE_SUITE)
      throw Error('invalid_issue');
    return { input, disclosures: [], evidenceToken: await mint(order.subject, { ...evidence }) };
  }
  if (order.kind === 'wallet') {
    const issuer = 'eip155:34348:' + order.subject;
    const envelope = await issueSdJwt({
      issuer, keyId: order.keyId, vct: order.credentialType, holderPublicKeyJwk: order.holderKey,
      plainClaims: {
        '@context': ['https://www.w3.org/ns/credentials/v2', { MyOrgWalletStatement: 'https://skills.demo/myorgwallet#MyOrgWalletStatement' }],
        type: ['VerifiableCredential', order.credentialType], issuer: 'did:pkh:' + issuer,
        credentialSubject: { id: 'https://www.faithnet.me/.well-known/genid/' + order.pseudonym.slice(2) },
        iat: time,
      },
      sdClaims: { subject: order.pseudonym, draft: order.draft },
      sign: async bytes => { capture(bytes); return 'unsigned'; },
    });
    disclosures = envelope.split('~').slice(1, -1);
  } else {
    const prepared = await issueOpenAcCredential({
      issuer: order.issuer, claims: order.claims, holderDeviceKey: order.holderKey, size: order.size,
      now: () => time, expiresAt: order.expiresAt,
      // The SDK serializes the envelope to return disclosures. Discard
      // this unsigned envelope. Only AKCS can supply the actual signature.
      sign: async bytes => { capture(bytes); return new Uint8Array(64); },
    });
    disclosures = prepared.disclosures;
  }
  if (!input || !disclosures.length) throw Error('invalid_issue');
  const evidenceToken = await mint(order.subject, {
    digest: sha256(new TextEncoder().encode(input)), issuer_key_id: order.keyId, credential_type: order.credentialType,
  });
  return { input, disclosures, evidenceToken };
}
