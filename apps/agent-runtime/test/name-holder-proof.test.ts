// The holder proof for an owned name (ap-federation spec 464).
import {expect,it} from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import type { SigningEnv } from '../src/email-holder-proof.js';
import type { HolderProofRequest } from '../src/federated-holder.js';
import { nameSigningInput, signNameProof, verifyNameProof } from '../src/name-holder-proof.js';

const addr=(n:string)=>'0x'+n.repeat(40);
const hex=(n:string)=>'0x'+n.repeat(64);
export async function nameFixture(operation:'enrol'|'registered'|'offer'='registered') {
  const key=LocalEs256Signer.generate();
  const {x,y}=key.publicJwk();
  const publicKeyJwk={x:x!,y:y!,kty:'EC' as const,crv:'P-256' as const};
  const site={origin:'https://home.example.invalid',estate:'test-home',chainId:11,audience:addr('2'),nameIssuer:addr('3')};
  const pins={issuer:'eip155:22:'+site.nameIssuer,kid:'name-holder:example',venue:'https://names.example.invalid',publicKeyJwk};
  const scope={origin:site.origin,estate:site.estate,subject:'eip155:11:'+addr('1'),audience:site.audience};
  const operationId=hex('4');
  const action={issuer:site.nameIssuer,purpose:'name.register',operation,
    reference:operation==='offer'?crypto.randomUUID():operationId} as const;
  const state={at:Date.now(),granted:true,evidence:true,count:0,approved:false};
  const request:HolderProofRequest={
    action,binding:{...scope,operationId,request:operationId,name:'sample.me',quoteDigest:hex('5'),holder:crypto.randomUUID(),
      validUntil:state.at+3600000},expiresAt:state.at+30000,
    authorization:{decision:'match',validUntil:state.at+30000,delegationDigest:digest({custody:1}),
      consentDigest:digest({consent:true}),intentDigest:digest({scope,operation:'proof',operationId,action})},
    nonce:crypto.randomUUID(),
  };
  let message='',inputDigest='';
  const env:SigningEnv={
    HOLDER_KEY:JSON.stringify(pins),HOLDER_SITE:JSON.stringify(site),
    HOLDER_AKCS:JSON.stringify({baseUrl:'https://custody.example.invalid',tenantId:'holder',keyId:'device'}),
    HOLDER_APPROVAL:{async authorizeSigning(proof) {
      if(!state.granted||state.approved||digest(proof)!==digest(request))return null;
      state.approved=true;
      return {proofDigest:digest(proof),validUntil:proof.expiresAt};
    }},
    HOLDER_AUTHORITY:{
      async workload(input){return {...input,token:'synthetic',expiresAt:state.at+30000};},
      async evidence({request:r,issuedAt,proofDigest}) {
        if(digest(r)!==proofDigest||!state.approved)throw Error();
        message=nameSigningInput(site,pins,r,issuedAt,state.at);
        inputDigest='0x'+Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(message))).toString('hex');
        return {audience:pins.venue,evidenceToken:'test-release',expiresAt:r.expiresAt,
          inputDigest:state.evidence?inputDigest:digest({other:'operation'})};
      },
    },
    AKCS:{async fetch(req){
      const meta={protectionLevel:'CVM_WRAPPED',publicKeyJwk:{...publicKeyJwk,kid:'device'}};
      if(req.url==='https://custody.example.invalid/v1/keys/device/public-key')return Response.json(meta);
      const body=await req.json() as {digest:string};
      if(!inputDigest||body.digest!==inputDigest)throw Error();
      state.count++;
      const sig=await key.sign(new TextEncoder().encode(message));
      return Response.json({...meta,signatureEncoding:'RS_64',signature:'0x'+Buffer.from(sig).toString('hex')});
    }},
  };
  return {env,state,request,site,pins,now:()=>state.at};
}

it('signs each name operation once, under consent and independent custody evidence',async()=>{
  for(const operation of ['enrol','registered','offer'] as const){
    const {env,state,request,now}=await nameFixture(operation);
    const proof=await signNameProof(env,request,now);
    const verifier={HOLDER_SITE:env.HOLDER_SITE,HOLDER_KEY:env.HOLDER_KEY};
    expect(JSON.parse(Buffer.from(proof.split('.')[0]!,'base64url').toString())).toMatchObject({typ:'ap-name-holder+jwt'});
    expect(await verifyNameProof(verifier,proof,request,now)).toBe(true);
    expect(await verifyNameProof(verifier,proof,{...request,nonce:crypto.randomUUID()},now)).toBe(false);
    await expect(signNameProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(state.count).toBe(1);
    state.at=request.expiresAt;
    expect(await verifyNameProof(verifier,proof,request,now)).toBe(false);
  }
});

it('refuses a mailbox binding, another issuer, a reference that is not the operation, and unapproved signing',async()=>{
  const changes:Record<string,(r:HolderProofRequest,state:{granted:boolean;evidence:boolean})=>void>={
    mailbox:r=>Object.assign(r.binding,{mailboxVersion:crypto.randomUUID()}),
    issuer:r=>{r.action.issuer=addr('9');},
    purpose:r=>{r.action.purpose='email.connect';},
    reference:r=>{r.action.reference=hex('6');},
    request:r=>Object.assign(r.binding,{request:hex('6')}),
    name:r=>Object.assign(r.binding,{name:'Sample.me'}),
    intent:r=>{r.authorization.intentDigest=r.authorization.consentDigest;},
    consent:(_,s)=>{s.granted=false;},
    evidence:(_,s)=>{s.evidence=false;},
  };
  for(const change of Object.values(changes)){
    const {env,state,request,now}=await nameFixture();
    change(request,state);
    await expect(signNameProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(state.count).toBe(0);
  }
});

// The estate's member attestation (spec 465 §4): the same key and issuer, its
// own purpose and its own binding field set.
import { memberOperation } from '../src/name-holder-proof.js';
async function memberFixture(operation:'member'|'offer'='member') {
  const f=await nameFixture();
  const {subject,estate,origin,audience}=f.request.binding;
  const scope={subject,estate,origin,audience};
  const operationId=memberOperation(subject,estate,origin);
  const action={issuer:f.site.nameIssuer,purpose:'estate.member',operation,
    reference:operation==='offer'?'b'+crypto.randomUUID().slice(1):operationId} as const;
  // Mutated in place: the fixture's approval compares against this same object.
  const r=f.request as unknown as Record<string,unknown>;
  r.action=action;
  r.binding={...scope,operationId,request:operationId,holder:crypto.randomUUID(),validUntil:f.state.at+3600000};
  f.request.authorization.intentDigest=digest({scope,operation:'proof',operationId,action});
  return {...f,scope,operationId};
}

it('signs a member attestation and its offer read once each, and recomputes the operation',async()=>{
  for(const operation of ['member','offer'] as const){
    const {env,state,request,now,operationId}=await memberFixture(operation);
    expect(operationId).toBe(digest({type:'estate.member.v1',subject:request.binding.subject,
      estate:request.binding.estate,origin:request.binding.origin}));
    const proof=await signNameProof(env,request,now);
    const verifier={HOLDER_SITE:env.HOLDER_SITE,HOLDER_KEY:env.HOLDER_KEY};
    const payload=JSON.parse(Buffer.from(proof.split('.')[1]!,'base64url').toString());
    expect(Object.keys(payload.request.binding).sort().join(' ')).toBe('audience estate holder operationId origin request subject validUntil');
    expect(Object.keys(payload.request.action).sort().join(' ')).toBe('issuer operation purpose reference');
    expect(payload.request.action).toMatchObject({purpose:'estate.member',operation});
    expect(await verifyNameProof(verifier,proof,request,now)).toBe(true);
    await expect(signNameProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(state.count).toBe(1);
  }
});

it('never lets a proof of one shape pass as the other',async()=>{
  // A name binding under the member purpose, and a member binding under the name purpose.
  const name=await nameFixture();
  (name.request.action as {purpose:string}).purpose='estate.member';
  await expect(signNameProof(name.env,name.request,name.now)).rejects.toThrow('holder_proof_unavailable');
  for(const operation of ['registered','enrol','member'] as const){
    const member=await memberFixture();
    Object.assign(member.request.action,{purpose:'name.register',operation});
    await expect(signNameProof(member.env,member.request,member.now)).rejects.toThrow('holder_proof_unavailable');
    expect(member.state.count).toBe(0);
  }
  // A signed member proof does not verify against a name request, nor the reverse.
  const m=await memberFixture(), n=await nameFixture();
  const proof=await signNameProof(m.env,m.request,m.now);
  const verifier={HOLDER_SITE:m.env.HOLDER_SITE,HOLDER_KEY:m.env.HOLDER_KEY};
  expect(await verifyNameProof(verifier,proof,n.request,m.now)).toBe(false);
});

it('refuses a member proof for another estate, origin, audience, subject or operation',async()=>{
  const changes:Record<string,(r:HolderProofRequest)=>void>={
    estate:r=>Object.assign(r.binding,{estate:'other-home'}),
    origin:r=>Object.assign(r.binding,{origin:'https://other.example.invalid'}),
    audience:r=>Object.assign(r.binding,{audience:addr('8')}),
    subject:r=>Object.assign(r.binding,{subject:'eip155:11:'+addr('7')}),
    chain:r=>Object.assign(r.binding,{subject:'eip155:12:'+addr('1')}),
    // Internally consistent, but not the digest of this subject, estate and origin.
    operation:r=>{Object.assign(r.binding,{operationId:hex('4'),request:hex('4')});r.action.reference=hex('4');},
    request:r=>Object.assign(r.binding,{request:hex('6')}),
    holder:r=>Object.assign(r.binding,{holder:(r.binding as {operationId:string}).operationId}),
    named:r=>Object.assign(r.binding,{name:'sample.me',quoteDigest:hex('5')}),
    reference:r=>{r.action.reference=hex('6');},
    issuer:r=>{r.action.issuer=addr('9');},
  };
  for(const [label,change] of Object.entries(changes)){
    const {env,state,request,now,scope}=await memberFixture();
    change(request);
    // Even with an authorization that matches the changed request.
    const b=request.binding as unknown as {operationId:string};
    request.authorization.intentDigest=digest({scope:label==='named'?scope:
      {subject:request.binding.subject,estate:request.binding.estate,origin:request.binding.origin,audience:request.binding.audience},
      operation:'proof',operationId:b.operationId,action:request.action});
    await expect(signNameProof(env,request,now),label).rejects.toThrow('holder_proof_unavailable');
    expect(state.count).toBe(0);
  }
  // An offer handle that is not the issuer's member prefix.
  const offer=await memberFixture('offer');
  offer.request.action.reference='a'+crypto.randomUUID().slice(1);
  offer.request.authorization.intentDigest=digest({scope:offer.scope,operation:'proof',operationId:offer.operationId,action:offer.request.action});
  await expect(signNameProof(offer.env,offer.request,offer.now)).rejects.toThrow('holder_proof_unavailable');
});
