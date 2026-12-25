// The naming station's evidence broker (ap-federation spec 464). The VM
// rebuilds each message from pinned operator configuration, the verified
// decision and the issuer's reservation. Caller digests are comparisons.
// There is no mailbox and no connection receipt on this path. The station
// issues Name Registered and, when the operator pins a `member` profile, the
// estate's member attestation (spec 465 §4) under the same issuer and key.
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { sha256 } from 'viem';
import { p256JwkThumbprint } from '@agenticprimitives/key-custody';
import { bitstringStatusEntries, credentialDigestOf as digest, issueVcJwt } from '@agenticprimitives/verifiable-credentials';
import { nameSigningInput } from '../name-holder-proof.js';
import { type HolderProofRequest } from '../federated-holder.js';
import { same } from './email-broker.js';
import { managedAuthority, nameTenant, origin, point, requireBroker as check, signingAuthority, time, word, type Workload } from './email-workload.js';

const addr=z.string().regex(/^0x(?!0{40}$)[a-f0-9]{40}$/);
const hash=z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/);
const opaque=z.string().regex(/^[\w-]{22,128}$/);
const text=z.string().min(1).max(256);
const caip=z.string().regex(/^eip155:[1-9]\d*:0x(?!0{40}$)[a-f0-9]{40}$/);
const id=z.uuid();
const count=z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
const index=z.number().int().min(0).safe();
const label=z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/);
const site=z.strictObject({origin,estate:word,chainId:time,audience:addr,nameIssuer:addr});
const profileOf=(lifetime:number)=>z.strictObject({
  account:caip,did:text,typeId:text,context:z.record(text,text),keyId:z.literal('issuer-key:vc-jose:name-registered-v1'),
  publicKeyJwk:point,pins:z.strictObject({definitionDigest:hash,policyDigest:hash}),
  rootDigest:hash,frameworkDigest:hash,lifetimeSeconds:time.max(lifetime),revocationList:text,suspensionList:text,tokenList:z.string().regex(/^[a-zA-Z0-9:_-]{1,256}$/).refine(v=>v!=='jose'),
});
const profile=profileOf(86400);
// Absent means the member type is not offered here. Names are unaffected.
const memberProfile=profileOf(30*86400);
export const namePins=z.strictObject({
  baseUrl:origin,site,profile,member:memberProfile.optional(),holderKeyId:id,credentialKeyId:id,vaultKeyId:id,
  holder:z.strictObject({issuer:caip,venue:origin,kid:word,publicKeyJwk:point}),
  evidence:signingAuthority,
});
export type NamePins = z.infer<typeof namePins>;
// Public chain coordinates only. `verification` is the issuer's reading of
// them and is outside the evidence digest.
const observation=z.strictObject({
  operationId:hash,quoteDigest:hash,name:label,registry:addr,chainId:time,owner:addr,epoch:index,
  blockNumber:count,blockHash:hash,transactionHash:hash,logIndex:index,node:hash,binding:z.literal('origin-act-v1'),
  origin:z.strictObject({chainId:time,credits:addr,bridge:addr,transactionHash:hash,blockNumber:count,blockHash:hash,
    paidLogIndex:index,message:hash}),
  verification:z.strictObject({binding:hash,finalizedBlockHash:hash,finalizedBlockNumber:count}),
});
// The estate's attestation. Nothing here is chain state in this wave; `agent`
// is where the station's reading of the agent account will go.
const attestation=z.literal('estate-attestation-v1');
const memberObservation=z.strictObject({
  binding:attestation,operationId:hash,subject:caip,estate:word,origin,audience:addr,
  verification:z.strictObject({binding:attestation,agent:z.strictObject({chainId:time,factory:addr,custodyEpoch:index,
    finalizedBlockHash:hash,finalizedBlockNumber:count}).optional()}),
});
const reserved={
  issuer:caip,requestDigest:hash,evidenceDigest:hash,observedAt:time,operationId:hash,offerRef:z.uuidv4(),
  slots:z.strictObject({bitstring:z.number().int().min(0).max(131071),token:z.number().int().min(0).max(131071)}),
  profileDigest:hash,grant:z.object({decision:z.literal('match'),leafDigest:hash,checkedAt:time,freshUntil:time,
    path:z.array(z.object({subject:caip,role:word}).passthrough()).min(2)}).passthrough(),
};
// An unknown type has no schema. A type is never defaulted.
const reservation=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('NameRegistered'),observation,...reserved}),
  z.strictObject({type:z.literal('EstateMember'),observation:memberObservation,...reserved}),
]);
const holderDecision=z.strictObject({proofDigest:hash,validUntil:time});
// The issuer vault's approval. It read the registration from the chain itself
// and names the private request the reservation's digest commits to.
const recordDecision=z.strictObject({reservationDigest:hash,subject:caip,validUntil:time,grantDigest:hash,freshUntil:time,
  binding:z.strictObject({request:hash,holder:opaque,estate:word,origin,audience:addr})});
const release=z.strictObject({request:z.unknown(),proofDigest:hash,issuedAt:time});
const command=z.discriminatedUnion('operation',[
  z.strictObject({operation:z.literal('workload'),access:z.unknown()}),
  z.strictObject({operation:z.literal('holder'),release,decision:holderDecision}),
  z.strictObject({operation:z.literal('issue'),reservation,claims:z.unknown(),decision:recordDecision}),
]);
const bytes=(text:string)=>new TextEncoder().encode(text);
type Ports={consume(...ids:string[]):boolean; bind(key:string,value:string):boolean; workload:Workload; now():number};

/** One reservation, one document. The first approval records the document's
 * signing claims; a later one stands only for the same claims. A reservation
 * whose enrolment failed is signed again, and never for another document. */
export function issueBindings(db:DatabaseSync) {
  const insert=db.prepare('INSERT OR IGNORE INTO releases (id, attempt) VALUES (?,?)');
  const read=db.prepare('SELECT attempt FROM releases WHERE id = ?');
  return (key:string,value:string)=>{
    const id=digest({type:'bind',key});
    insert.run(id,value);
    return read.get(id)?.attempt===value;
  };
}

export function createNameBroker(config:NamePins, ports:Ports) {
  const {baseUrl,site,profile:p,member:m,holderKeyId,credentialKeyId,vaultKeyId,holder,evidence}=namePins.parse(config);
  const {now,consume,bind,workload}=ports;
  const authority=managedAuthority(evidence,now);
  const did='did:web:'+new URL(holder.venue).hostname+':a:'+site.nameIssuer;
  check(p.account===holder.issuer && p.account.split(':')[2]===site.nameIssuer && p.did===did &&
    site.audience!==site.nameIssuer &&
    [p.revocationList,p.suspensionList].every(u=>u.startsWith(holder.venue+'/')) &&
    new Set([holderKeyId,credentialKeyId,vaultKeyId]).size===3 &&
    new Set([authority.kid,...[holder,p].map(k=>p256JwkThumbprint(k.publicKeyJwk))]).size===3);
  // The member type has the names issuer, key and lists, and its own type and policy.
  if(m) check(m.account===p.account && m.did===p.did && m.keyId===p.keyId && same(m.publicKeyJwk,p.publicKeyJwk) &&
    m.revocationList===p.revocationList && m.suspensionList===p.suspensionList && m.tokenList===p.tokenList &&
    m.frameworkDigest===p.frameworkDigest && m.typeId!==p.typeId &&
    m.pins.definitionDigest!==p.pins.definitionDigest && m.pins.policyDigest!==p.pins.policyDigest);
  const access={
    holder:{baseUrl,tenantId:nameTenant('holder'),keyId:holderKeyId,purpose:'ES256_SHA256'},
    issuer:{baseUrl,tenantId:nameTenant('vc'),keyId:credentialKeyId,purpose:'ES256_ISSUE_SHA256',issuer:p.account},
  };
  return async (role:'issuer'|'holder'|'vault',input:unknown,lease:number)=>{
    const cmd=command.parse(input);
    check(lease>now());
    if (role==='vault') {
      check(cmd.operation==='workload');
      const operation=z.enum(['data-key-generate','data-key-unwrap']).parse((cmd.access as {operation:string}).operation);
      const pin={operation,baseUrl,tenantId:nameTenant('data'),keyId:vaultKeyId,purpose:'vault-kek:'+site.nameIssuer};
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
      const message=nameSigningInput(site,holder,request,issuedAt,now());
      // Without a member profile only a name proof is signed here.
      check(m || (request.action.purpose==='name.register' && 'name' in request.binding));
      const d=sha256(bytes(message));
      check(proofDigest===digest(request) && cmd.decision.proofDigest===proofDigest &&
        cmd.decision.validUntil===request.expiresAt && request.expiresAt>now() &&
        consume('name-holder:'+proofDigest,'name-nonce:'+request.nonce));
      const approval=await authority.mint(request.binding.subject,Math.min(lease,request.expiresAt),{
        digest:d,venue:holder.venue,predicate_digest:proofDigest});
      return {inputDigest:d,evidenceToken:approval.token,audience:holder.venue,expiresAt:approval.expiresAt};
    }
    check(role==='issuer');
    const {reservation:r,decision:a}=cmd;
    const at=now(), start=Math.floor(r.observedAt/1000), b=a.binding;
    // A name's evidence is chain state the issuer vault proves again before it
    // approves this signature. The reservation is the registration and its
    // holder; the holder's validity is per proof and only bounds this signing.
    const expiresAt=a.validUntil;
    // Each type is checked against its own profile, so a reservation of one
    // type is never signed under the other's.
    let profile:typeof p, credentialSubject:Record<string,unknown>;
    if(r.type==='NameRegistered') {
      const {verification,...o}=r.observation;
      profile=p;
      credentialSubject={name:o.name,epoch:o.epoch};
      check(verification &&
        // The subject is the origin agent that paid for and owns the name.
        a.subject==='eip155:'+site.chainId+':'+o.owner && o.origin.chainId===site.chainId &&
        r.evidenceDigest===digest(o) && b.request===o.operationId &&
        r.requestDigest===digest({subject:a.subject,request:b.request,holder:b.holder,origin:b.origin,audience:b.audience,
          estate:b.estate,operationId:o.operationId,quoteDigest:o.quoteDigest,name:o.name}) &&
        o.operationId===r.operationId && r.offerRef.startsWith('a'));
    } else {
      check(m && r.type==='EstateMember');
      const {verification,...o}=r.observation;
      profile=m;
      // The subject is named in the claims as well as in `holder` (the issuer builds the same document).
      credentialSubject={id:a.subject,estate:site.estate,origin:site.origin};
      // The whole observation is rebuilt from this site and the approved
      // subject. The reservation's copy is only compared.
      const subject=a.subject, [,chain]=subject.split(':');
      const operationId=digest({type:'estate.member.v1',subject,estate:site.estate,origin:site.origin});
      const rebuilt={binding:'estate-attestation-v1',operationId,subject,estate:site.estate,origin:site.origin,audience:site.audience};
      check(verification && chain===String(site.chainId) && (!verification.agent || verification.agent.chainId===site.chainId) &&
        same(o,rebuilt) && r.evidenceDigest===digest(rebuilt) && r.operationId===operationId &&
        b.request===operationId && b.holder!==b.request &&
        r.requestDigest===digest({subject,request:b.request,holder:b.holder,origin:site.origin,audience:site.audience,
          estate:site.estate,operationId}) &&
        r.offerRef.startsWith('b'));
    }
    check(a.reservationDigest===digest(r) && a.grantDigest===r.grant.leafDigest &&
      a.freshUntil>at && a.freshUntil<=at+30_000 && a.validUntil>at && a.validUntil<=at+3600000 &&
      r.issuer===profile.account && r.profileDigest===digest(profile) &&
      b.origin===site.origin && b.estate===site.estate && b.audience===site.audience &&
      r.grant.path.at(-1)?.subject===profile.account && r.grant.path.at(-1)?.role==='issuer' &&
      r.observedAt<=at && at<expiresAt);
    const limit=Math.min(expiresAt,a.freshUntil,lease);
    const document={
      '@context':['https://www.w3.org/ns/credentials/v2',profile.context],
      id:'urn:uuid:'+r.offerRef,type:['VerifiableCredential',profile.typeId],issuer:profile.did,holder:a.subject,
      validFrom:new Date(start*1000).toISOString(),validUntil:new Date((start+profile.lifetimeSeconds)*1000).toISOString(),
      credentialSubject,credentialProfile:profile.pins,credentialStatus:bitstringStatusEntries({
        index:r.slots.bitstring,revocationList:profile.revocationList,suspensionList:profile.suspensionList}),
    };
    // Use Core's own JOSE serialization. No key is invoked during preparation.
    const stop=Error('prepared'); let expected: {digest:string}|undefined;
    try {
      await issueVcJwt(document,{facet:{subjectAgent:site.nameIssuer as `0x${string}`,keyId:profile.keyId,
        publicKeyJwk:profile.publicKeyJwk,credentialTypes:[profile.typeId],suite:'es256-vc-jose'},
        evidence:async claims=>{expected=claims;throw stop;},
        signer:{alg:'ES256',async sign(){throw Error('unexpected_signature');}}});
    } catch (err) { if(err!==stop) throw err; }
    // The reservation fixes the document. It may be signed again after a
    // failed enrolment, and only ever as these same claims.
    check(expected && same(cmd.claims,expected) && bind('name-issue:'+a.reservationDigest,digest(expected)));
    const result=await authority.mint(profile.account,limit,{digest:expected.digest,issuer_key_id:profile.keyId,credential_type:profile.typeId});
    return {evidenceToken:result.token,audience:profile.keyId};
  };
}
