// Spec 462 `6. This composition runs in the private operator process.
// Only publish() and public verification may cross into a serving Worker.
import { type AgenticKmsConfig, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { createManagedEs256, type ManagedSigningOptions } from './evidence/managed-es256.js';
import { createStatusPublisher, type StatusSigner } from './issuer-publish.js';
import type { IssuerStatusSource, PublicationService, PublisherConfig, StatusRevisionInput,
  VerifiedStatusHead } from './issuer-status-set.js';

const purpose = 'ES256_STATUS_REVISION_SHA256';
type PublicKey = ManagedSigningOptions['publicKeyJwk'];
type Evidence = (i: { message: Uint8Array; digest: Uint8Array }) => Promise<{audience:string; evidenceToken:string}>;

// Inject the versioned Core packages at the operator's composition boundary.
// These methods are required together. Earlier clients lack the revision purpose.
export interface PublicationCore {
  createAkcsEs256Signer(config: AgenticKmsConfig, request: {
    keyId:string; signingPurpose:'ES256_STATUS_SHA256' | typeof purpose; evidence?:Evidence;
  }):Promise<StatusSigner & {publicJwk():PublicKey}>;
  issueStatusRevision(input:StatusRevisionInput & {keyId:string; signer:StatusSigner}):Promise<string>;
  verifyStatusRevision(token:string, input:StatusRevisionInput & {
    keyId:string;publicKeyJwk:Record<string,unknown>;nowSeconds:number;
  }):Promise<boolean>;
}
export interface CustodiedPublication {
  publisher: Omit<PublisherConfig,'signerFor'>;
  source: IssuerStatusSource;
  core: PublicationCore;
  lists: AgenticKmsConfig;
  /** Separate Token Status List caller for a deployment with per-key grants. */
  tokenLists?: AgenticKmsConfig;
  revisions: AgenticKmsConfig;
  keyId: string;
  publicationKeyId: string;
  publicKeyJwk: PublicKey;
  approval: { issuer:string; audience:string; managed:ManagedSigningOptions };
  /** Vault checks the current scoped delegation and ledger entitlement at each release. */
  authorizeRelease(head:VerifiedStatusHead):Promise<boolean>;
}
const encode = (o:unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function keyId(jwk:unknown) {
  const key=jwk as PublicKey;
  if (key?.kty!=='EC' || key.crv!=='P-256' || 'd' in key ||
      ![key.x,key.y].every(v=>typeof v==='string' && /^[\w-]{43}$/.test(v) && Buffer.from(v,'base64url').toString('base64url')===v))
    throw Error('publication_key_invalid');
  return p256JwkThumbprint(key);
}
export function createCustodiedPublication(options: CustodiedPublication):PublicationService & Pick<IssuerStatusSource,'current'> {
  const {core,source,authorizeRelease,publicationKeyId,keyId:revisionId}=options;
  const {now,liveness,homeOrigin}=options.publisher;
  const issuer=structuredClone(options.publisher.issuer);
  const account='eip155:'+issuer.chainId+':'+issuer.agent.toLowerCase();
  const lists={...options.lists}, revisions={...options.revisions};
  const tokenLists=options.tokenLists ? {...options.tokenLists} : undefined;
  if (tokenLists && (tokenLists.tenantId!==lists.tenantId || tokenLists.baseUrl!==lists.baseUrl ||
      new Set([tokenLists.tokenProvider,lists.tokenProvider,revisions.tokenProvider]).size!==3))
    throw Error('publication_configuration_invalid');
  const publicKeyJwk={...options.publicKeyJwk};
  const revisionKid=keyId(publicKeyJwk);
  const {issuer:iss,audience:aud,managed}=options.approval;
  const authority=createManagedEs256(managed);
  if (issuer.statusMode!=='vault' || !/^https:\/\//.test(homeOrigin) || new URL(homeOrigin).origin!==homeOrigin ||
      !/^issuer-publication:[A-Za-z0-9._:-]{1,190}$/.test(publicationKeyId) ||
      !/^https:\/\//.test(iss) || !aud || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(revisionId) ||
      !lists.tenantId || revisions.tenantId!==lists.tenantId || revisions.baseUrl!==lists.baseUrl ||
      !/^https:\/\//.test(lists.baseUrl) || lists.tokenProvider===revisions.tokenProvider ||
      new Set([revisionId,...issuer.facets.map(f=>f.akcsKeyId)]).size!==3 ||
      new Set([authority.kid,revisionKid,...issuer.facets.map(f=>keyId(f.document.facet.publicKeyJwk))]).size!==4)
    throw Error('publication_configuration_invalid');

  const verifyRevision = async(token:string,input:StatusRevisionInput) => {
    const nowSeconds=Math.floor(now()/1000);
    if (input.issuer!==account || input.url!==homeOrigin+'/status/revision' ||
        !await core.verifyStatusRevision(token,{...input,keyId:publicationKeyId,publicKeyJwk,nowSeconds})) return false;
    // An intact cached signature must not survive withdrawal of publication rights.
    const head=await source.current();
    return !!head && head.issuer===account && head.sequence===input.sequence && await authorizeRelease(head)===true &&
      now()<Math.min(head.freshUntilMs,input.expiresAt*1000);
  };

  async function publish(...args:never[]) {
    if (args.length) throw Error('publication_takes_no_input');
    let original:VerifiedStatusHead|undefined;
    const authorize=async(head:VerifiedStatusHead)=>{
      if (!original) original=Object.freeze({...head});
      const first=original;
      return head.issuer===account && head.sequence===first.sequence && head.count===first.count &&
        head.inventoryDigest===first.inventoryDigest && await authorizeRelease(first)===true &&
        now()<Math.min(first.freshUntilMs,head.freshUntilMs);
    };
    async function requireCurrent() {
      const head=await source.current();
      if (!original || !head || !await authorize(head)) throw Error('publication_authority_denied');
      return original;
    }
    const publisher=createStatusPublisher({issuer,homeOrigin,liveness,now,async signerFor(facet) {
      const caller=facet.suite==='es256-sd-jwt' && tokenLists ? tokenLists : lists;
      const signer=await core.createAkcsEs256Signer(caller,{keyId:facet.akcsKeyId,signingPurpose:'ES256_STATUS_SHA256'});
      if (keyId(signer.publicJwk())!==keyId(facet.document.facet.publicKeyJwk)) throw Error('publication_list_key_changed');
      return {signer:{alg:'ES256',async sign(message) {
        await requireCurrent();
        return signer.sign(message);
      }}};
    }},source,{authorize,verifyRevision,async issueRevision(input) {
      // Issue a short-lived approval only within this one complete publication.
      // No remote request can choose message bytes, issuer, audience, or purpose.
      let approved=false;
      const signer=await core.createAkcsEs256Signer(revisions,{
        keyId:revisionId,signingPurpose:purpose,async evidence({message,digest}) {
          if (approved) throw Error('publication_approval_reused');
          approved=true;
          const computed=Buffer.from(await crypto.subtle.digest('SHA-256',Uint8Array.from(message)));
          if (!computed.equals(Buffer.from(digest))) throw Error('publication_digest_changed');
          const head=await requireCurrent();
          const iat=Math.floor(now()/1000),exp=Math.min(iat+60,Math.floor(head.freshUntilMs/1000),input.expiresAt);
          if (head.sequence!==input.sequence || exp<=iat || iat<input.issuedAt) throw Error('publication_expired');
          const body={iss,aud,sub:account,iat,exp,tenant_id:revisions.tenantId,key_id:revisionId,
            publication_key_id:publicationKeyId,status_sequence:String(head.sequence),
            signing_purpose:purpose,digest:'0x'+computed.toString('hex')};
          const bytes=encode({alg:'ES256',kid:authority.kid,typ:'JWT'})+'.'+encode(body);
          const signature=await authority.sign(new TextEncoder().encode(bytes));
          await requireCurrent();
          if (now()>=exp*1000) throw Error('publication_approval_expired');
          return {audience:publicationKeyId,evidenceToken:bytes+'.'+Buffer.from(signature).toString('base64url')};
        },
      });
      if (keyId(signer.publicJwk())!==revisionKid) throw Error('publication_revision_key_changed');
      const token=await core.issueStatusRevision({...input,keyId:publicationKeyId,signer});
      if (!approved || !await verifyRevision(token,input)) throw Error('publication_revision_refused');
      return token;
    }});
    return publisher.publish();
  }
  async function current(...args:never[]) {
    if (args.length) throw Error('publication_takes_no_input');
    const head=await source.current();
    if (!head || head.issuer!==account || !await authorizeRelease(head) || now()>=head.freshUntilMs) return null;
    const {issuer,sequence,count,inventoryDigest,freshUntilMs}=head;
    return {issuer,sequence,count,inventoryDigest,freshUntilMs};
  }
  return Object.freeze({current,publish,verifyRevision});
}
