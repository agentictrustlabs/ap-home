// Connect uses its own issuer dependencies. The workload submits references
// only. Core signs exactly the bytes the independent authority reconstructed.
//
// Two answers, by the installation (Ring 0 spec 465 §6.2.3). Where the estate's
// issuing key is reached only from the estate station on the operator's host,
// the authority's answer IS the issuing signature over those bytes and this
// workload asks no key service. Otherwise the answer is evidence, and the
// workload's own issuing caller asks the key service under it. Never both.
import { credentialDigestOf, issueVcJwt, VC_JOSE_SUITE, type VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import type { CredentialIssueDeps } from './credential-issue.js';
import type { EstateBadgeOrder } from './evidence/client.js';
import { estateCredentialTypeById } from './estate-credential-types.js';

export async function signApprovedEstateBadge(
  deps: Pick<CredentialIssueDeps,'prepareIssuance'|'issuingSign'>,
  order: EstateBadgeOrder,
  credential: Record<string,unknown>,
  facet: VcJwtIssuerFacet,
) {
  const request=structuredClone(order);
  const document=structuredClone(credential);
  const current=structuredClone(facet);
  // The order names a row of the estate's table; the live facet must sign every type that row puts in a credential.
  const row=estateCredentialTypeById(request.credentialType,request.profile);
  const signs=current.credentialTypes;
  if(request.kind!=='estate-membership' || !row ||
    current.subjectAgent!==request.subject || current.keyId!==request.keyId || current.suite!==VC_JOSE_SUITE ||
    !signs || !row.facetCredentialTypes.every(type=>signs.includes(type)))
    throw Error('estate_badge_facet');
  const {input,evidenceToken,disclosures,signature}=await deps.prepareIssuance(request);
  if((request.profile && !signature) || disclosures.length || !evidenceToken===!signature)throw Error('estate_badge_evidence');
  const jwt=await issueVcJwt(document,{
    facet:current,
    signer:{alg:'ES256',async sign(bytes) {
      if(new TextDecoder('utf-8',{fatal:true}).decode(bytes)!==input)throw Error('estate_badge_changed');
      if(!signature)return deps.issuingSign(request.akcsKeyId,bytes,{evidenceToken,audience:request.keyId});
      // The station's signature: the live facet's key over exactly these bytes, or nothing is issued.
      const made=Uint8Array.from(Buffer.from(signature,'base64url'));
      const {kty,crv,x,y}=current.publicKeyJwk as {kty:string;crv:string;x:string;y:string};
      const key=await crypto.subtle.importKey('jwk',{kty,crv,x,y},{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
      if(made.length!==64 || !await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,made,bytes as BufferSource))
        throw Error('estate_badge_signature');
      return made;
    }},
  });
  return {jwt,digest:credentialDigestOf(document)};
}
