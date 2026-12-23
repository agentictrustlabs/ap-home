// The VM reconstructs each message from pinned operator configuration, the
// verified decision and the issuer's reservation. Caller digests are comparisons.
import { z } from 'zod';
import { sha256 } from 'viem';
import { createAkcsEs256Signer, p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { bitstringStatusEntries, credentialDigestOf as digest, issueVcJwt } from '@agenticprimitives/verifiable-credentials';
import { holderSigningInput } from '../email-holder-proof.js';
import { type HolderProofRequest } from '../federated-holder.js';
import { defaultTenant, managedAuthority, origin, point, requireBroker as check, signingAuthority, time, word, type Workload } from './email-workload.js';

const addr=z.string().regex(/^0x(?!0{40}$)[a-f0-9]{40}$/);
const hash=z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/);
const opaque=z.string().regex(/^[\w-]{22,128}$/);
const text=z.string().min(1).max(256);
const caip=z.string().regex(/^eip155:[1-9]\d*:0x(?!0{40}$)[a-f0-9]{40}$/);
const id=z.uuid();
const site=z.strictObject({origin,estate:word,chainId:time,audience:addr,emailIssuer:addr});
const profile=z.strictObject({
  account:caip,did:text,typeId:text,context:z.record(text,text),keyId:z.literal('issuer-key:vc-jose:email-verified-v1'),
  publicKeyJwk:point,pins:z.strictObject({definitionDigest:hash,policyDigest:hash}),
  rootDigest:hash,frameworkDigest:hash,lifetimeSeconds:time.max(86400),revocationList:text,suspensionList:text,tokenList:z.string().regex(/^[a-zA-Z0-9:_-]{1,256}$/).refine(v=>v!=='jose'),
});
export const emailPins=z.strictObject({
  baseUrl:origin,site,profile,holderKeyId:id,credentialKeyId:id,receiptKeyId:id,vaultKeyId:id,
  holder:z.strictObject({issuer:caip,venue:origin,kid:word,publicKeyJwk:point}),
  receipt:z.strictObject({did:text,kid:text,publicKeyJwk:point}),
  evidence:signingAuthority,
});
export type EmailPins = z.infer<typeof emailPins>;
const observation=z.strictObject({
  operationId:opaque,issuer:addr,purpose:z.literal('email.connect'),request:opaque,holder:opaque,estate:word,
  origin,audience:addr,mailboxVersion:opaque,verifiedAt:time,expiresAt:time,
});
const reservation=z.strictObject({
  type:z.literal('EmailVerified'),issuer:caip,requestDigest:hash,evidenceDigest:hash,
  observation,observedAt:time,operationId:opaque,offerRef:z.uuidv4(),receiptRef:z.uuidv4(),
  slots:z.strictObject({bitstring:z.number().int().min(0).max(131071),token:z.number().int().min(0).max(131071)}),
  profileDigest:hash,grant:z.object({decision:z.literal('match'),leafDigest:hash,checkedAt:time,freshUntil:time,
    path:z.array(z.object({subject:caip,role:word}).passthrough()).min(2)}).passthrough(),
});
const holderDecision=z.strictObject({proofDigest:hash,validUntil:time});
const recordDecision=z.strictObject({reservationDigest:hash,subject:caip,validUntil:time,grantDigest:hash,freshUntil:time});
const release=z.strictObject({request:z.unknown(),proofDigest:hash,issuedAt:time});
const command=z.discriminatedUnion('operation',[
  z.strictObject({operation:z.literal('workload'),access:z.unknown()}),
  z.strictObject({operation:z.literal('holder'),release,decision:holderDecision}),
  z.strictObject({operation:z.literal('issue'),reservation,claims:z.unknown(),decision:recordDecision}),
  z.strictObject({operation:z.literal('receipt'),reservation,receipt:z.unknown(),decision:recordDecision}),
]);
export function same(a:unknown,b:object){
  // Nest all values to preserve even a stray top-level proof member.
  return a!==undefined && digest({value:a})===digest({value:b});
}
const enc=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
const bytes=(text:string)=>new TextEncoder().encode(text);
type Ports={
  consume(...ids:string[]):boolean; workload:Workload; now():number;
  fetch?:typeof fetch;
};
export function createEmailBroker(config:EmailPins, ports:Ports) {
  const {baseUrl,site,profile:p,holderKeyId,credentialKeyId,receiptKeyId,vaultKeyId,holder,receipt,evidence}=emailPins.parse(config);
  const {now,consume,workload}=ports;
  const authority=managedAuthority(evidence,now);
  const did='did:web:'+new URL(holder.venue).hostname+':a:'+site.emailIssuer;
  check(p.account===holder.issuer && p.account.split(':')[2]===site.emailIssuer && p.did===did &&
    site.audience!==site.emailIssuer && receipt.did===did && receipt.kid.startsWith(did+'#') &&
    [p.revocationList,p.suspensionList].every(u=>u.startsWith(holder.venue+'/')) &&
    new Set([holderKeyId,credentialKeyId,receiptKeyId,vaultKeyId]).size===4 &&
    new Set([authority.kid,...[holder,receipt,p].map(k=>p256JwkThumbprint(k.publicKeyJwk))]).size===4);
  const access={
    holder:{baseUrl,tenantId:defaultTenant('holder'),keyId:holderKeyId,purpose:'ES256_SHA256'},
    issuer:{baseUrl,tenantId:defaultTenant('vc'),keyId:credentialKeyId,purpose:'ES256_ISSUE_SHA256',issuer:p.account},
  };
  return async (role:'issuer'|'holder'|'vault',input:unknown,lease:number)=>{
    const cmd=command.parse(input);
    check(lease>now());
    if (role==='vault') {
      check(cmd.operation==='workload');
      const operation=z.enum(['data-key-generate','data-key-unwrap']).parse((cmd.access as {operation:string}).operation);
      const pin={operation,baseUrl,tenantId:defaultTenant('data'),keyId:vaultKeyId,purpose:'vault-kek:'+site.emailIssuer};
      check(same(cmd.access,pin));
      const jwt=await workload('data');
      check(jwt.expiresAt<=lease && now()<jwt.expiresAt);
      return {...pin,...jwt};
    }
    check(role==='issuer'||role==='holder');
    if(cmd.operation==='workload'){
      check(same(cmd.access,access[role]));
      const jwt=await workload(role==='holder'?'holder':'vc');
      check(jwt.expiresAt<=lease && now()<jwt.expiresAt);
      return {...access[role],...jwt};
    }
    if(cmd.operation==='holder'){
      check(role==='holder');
      const {issuedAt,proofDigest}=cmd.release;
      const request=cmd.release.request as HolderProofRequest;
      const message=holderSigningInput(site,holder,request,issuedAt,now());
      const d=sha256(bytes(message));
      check(proofDigest===digest(request) && cmd.decision.proofDigest===proofDigest &&
        cmd.decision.validUntil===request.expiresAt && request.expiresAt>now() &&
        consume('holder:'+proofDigest,'nonce:'+request.nonce));
      const approval=await authority.mint(request.binding.subject,Math.min(lease,request.expiresAt),{
        digest:d,venue:holder.venue,predicate_digest:proofDigest});
      return {inputDigest:d,evidenceToken:approval.token,audience:holder.venue,expiresAt:approval.expiresAt};
    }
    check(role==='issuer');
    const {reservation:r,decision:a}=cmd;
    const o=r.observation, at=now(), start=Math.floor(r.observedAt/1000);
    const {request,holder:ref,mailboxVersion,estate,origin,audience}=o;
    check(a.reservationDigest===digest(r) && a.grantDigest===r.grant.leafDigest &&
      a.freshUntil>at && a.freshUntil<=at+30_000 && a.subject.startsWith('eip155:'+site.chainId+':') &&
      a.validUntil>at && a.validUntil<=at+3600000 &&
      r.issuer===p.account && r.profileDigest===digest(p) && r.evidenceDigest===digest(o) &&
      r.requestDigest===digest({subject:a.subject,request,holder:ref,origin,audience,estate,validUntil:a.validUntil,mailboxVersion}) &&
      o.issuer===site.emailIssuer && origin===site.origin && estate===site.estate && audience===site.audience &&
      r.grant.path.at(-1)?.subject===p.account && r.grant.path.at(-1)?.role==='issuer' &&
      r.observedAt===o.verifiedAt && o.operationId===r.operationId && r.observedAt<=at &&
      o.expiresAt===Math.min(r.observedAt+300000,a.validUntil) && at<o.expiresAt &&
      r.offerRef.startsWith('e') && new Set([request,ref,mailboxVersion,r.offerRef,r.receiptRef,o.operationId]).size===6);
    const limit=Math.min(o.expiresAt,a.freshUntil,lease);
    if(cmd.operation==='issue'){
      const document={
        '@context':['https://www.w3.org/ns/credentials/v2',p.context],
        id:'urn:uuid:'+r.offerRef,type:['VerifiableCredential',p.typeId],issuer:p.did,holder:a.subject,
        validFrom:new Date(start*1000).toISOString(),validUntil:new Date((start+p.lifetimeSeconds)*1000).toISOString(),
        credentialSubject:{mailboxVerified:true},credentialProfile:p.pins,credentialStatus:bitstringStatusEntries({
          index:r.slots.bitstring,revocationList:p.revocationList,suspensionList:p.suspensionList}),
      };
      // Use Core's own JOSE serialization. No key is invoked during preparation.
      const stop=Error('prepared'); let expected: {digest:string}|undefined;
      try {
        await issueVcJwt(document,{facet:{subjectAgent:site.emailIssuer as `0x${string}`,keyId:p.keyId,
          publicKeyJwk:p.publicKeyJwk,credentialTypes:[p.typeId],suite:'es256-vc-jose'},
          evidence:async claims=>{expected=claims;throw stop;},
          signer:{alg:'ES256',async sign(){throw Error('unexpected_signature');}}});
      } catch (err) { if(err!==stop) throw err; }
      check(expected && same(cmd.claims,expected) && consume('issue:'+a.reservationDigest));
      const result=await authority.mint(p.account,limit,{digest:expected.digest,issuer_key_id:p.keyId,credential_type:p.typeId});
      return {evidenceToken:result.token,audience:p.keyId};
    }
    const header={alg:'ES256',typ:'ap-email-connection+jwt',kid:receipt.kid};
    const payload={iss:p.did,sub:ref,aud:audience,jti:r.receiptRef,purpose:'email.connect',request,estate,origin,
      mailboxVersion,challenge:o.operationId,offerRef:r.offerRef,iat:start,exp:Math.floor(o.expiresAt/1000)};
    check(same(cmd.receipt,{header,payload}) && now()<limit && consume('receipt:'+a.reservationDigest));
    const message=enc(header)+'.'+enc(payload);
    const token=await authority.mint(p.account,limit,{digest:sha256(bytes(message)),venue:site.origin,predicate_digest:a.reservationDigest});
    const signer=await createAkcsEs256Signer({baseUrl,tenantId:defaultTenant('receipt'),
      acceptedProtectionLevels:['CVM_WRAPPED'],maxRetries:0,tokenProvider:async()=>(await workload('receipt')).token,
      fetch:ports.fetch ?? fetch},{keyId:receiptKeyId,signingPurpose:'ES256_SHA256'});
    const key=signer.publicJwk();
    check(key.x===receipt.publicKeyJwk.x && key.y===receipt.publicKeyJwk.y && now()<token.expiresAt);
    const signature=await signer.sign(bytes(message),{audience:site.origin,evidenceToken:token.token});
    const verificationKey=await crypto.subtle.importKey('jwk',receipt.publicKeyJwk,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
    check(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},verificationKey,Uint8Array.from(signature),bytes(message)) && now()<token.expiresAt);
    return {receipt:message+'.'+Buffer.from(signature).toString('base64url')};
  };
}
