// The holder proof for an owned name (ap-federation spec 464) and for the
// estate's member attestation (spec 465 §4).
import {expect,it} from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import type { SigningEnv } from '../src/email-holder-proof.js';
import type { HolderProofRequest } from '../src/federated-holder.js';
import { memberOperation, nameSigningInput, signNameProof, verifyNameProof } from '../src/name-holder-proof.js';

const addr=(n:string)=>'0x'+n.repeat(40);
const hex=(n:string)=>'0x'+n.repeat(64);
type Operation='enrol'|'registered'|'offer'|'member'|'member-offer';
export async function nameFixture(kind:Operation='registered') {
  const member=kind==='member'||kind==='member-offer';
  const operation=kind==='member-offer'?'offer':kind;
  const key=LocalEs256Signer.generate();
  const {x,y}=key.publicJwk();
  const publicKeyJwk={x:x!,y:y!,kty:'EC' as const,crv:'P-256' as const};
  const site={origin:'https://home.example.invalid',estate:'test-home',chainId:11,audience:addr('2'),nameIssuer:addr('3')};
  const pins={issuer:'eip155:22:'+site.nameIssuer,kid:'name-holder:example',venue:'https://names.example.invalid',publicKeyJwk};
  const scope={origin:site.origin,estate:site.estate,subject:'eip155:11:'+addr('1'),audience:site.audience};
  const operationId=member?memberOperation(scope.subject,scope.estate,scope.origin):hex('4');
  const action={issuer:site.nameIssuer,purpose:member?'estate.member':'name.register',operation,
    reference:operation==='offer'?(member?'b':'a')+crypto.randomUUID().slice(1):operationId};
  const state={at:Date.now(),granted:true,evidence:true,count:0,approved:false};
  // The member shape is not in this Home's holder types; it arrives on the wire.
  const request={
    action,binding:{...scope,operationId,request:operationId,...(member?{}:{name:'sample.me',quoteDigest:hex('5')}),
      holder:crypto.randomUUID(),validUntil:state.at+3600000},expiresAt:state.at+30000,
    authorization:{decision:'match',validUntil:state.at+30000,delegationDigest:digest({custody:1}),
      consentDigest:digest({consent:true}),intentDigest:digest({scope,operation:'proof',operationId,action})},
    nonce:crypto.randomUUID(),
  } as unknown as HolderProofRequest;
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

it('signs a member proof and an offer read, and recomputes the operation from the subject, estate and origin',async()=>{
  for(const kind of ['member','member-offer'] as const){
    const {env,state,request,now}=await nameFixture(kind);
    const binding=request.binding as unknown as Record<string,unknown>;
    expect(Object.keys(binding).sort().join(' ')).toBe('audience estate holder operationId origin request subject validUntil');
    expect(binding.operationId).toBe(digest({type:'estate.member.v1',subject:binding.subject,estate:binding.estate,origin:binding.origin}));
    const proof=await signNameProof(env,request,now);
    const verifier={HOLDER_SITE:env.HOLDER_SITE,HOLDER_KEY:env.HOLDER_KEY};
    expect(await verifyNameProof(verifier,proof,request,now)).toBe(true);
    const {request:signed}=JSON.parse(Buffer.from(proof.split('.')[1]!,'base64url').toString());
    expect(signed.action).toMatchObject({purpose:'estate.member',operation:kind==='member'?'member':'offer'});
    // The same signature is not a proof of any name request.
    const {request:name}=await nameFixture(kind==='member'?'registered':'offer');
    for(const other of [name,{...request,action:name.action},{...request,binding:name.binding},
      {...name,action:request.action},{...name,binding:request.binding}])
      expect(await verifyNameProof(verifier,proof,other as HolderProofRequest,now)).toBe(false);
    await expect(signNameProof(env,request,now)).rejects.toThrow('holder_proof_unavailable');
    expect(state.count).toBe(1);
  }
});

it('refuses a member proof for other facts, a mixed shape, and an operation id it did not compute',async()=>{
  type R=Record<string,any>;
  const rebind=(r:R,patch:object)=>{
    // Even a request that is consistent with itself stops at the pinned site.
    Object.assign(r.binding,patch);
    const {subject,estate,origin,audience}=r.binding;
    const operationId=memberOperation(subject,estate,origin);
    Object.assign(r.binding,{operationId,request:operationId});
    if(r.action.operation==='member')r.action.reference=operationId;
    r.authorization.intentDigest=digest({scope:{subject,estate,origin,audience},operation:'proof',operationId,action:r.action});
  };
  const changes:Record<string,(r:R)=>void>={
    estate:r=>rebind(r,{estate:'other-home'}),
    origin:r=>rebind(r,{origin:'https://other.example.invalid'}),
    audience:r=>rebind(r,{audience:addr('7')}),
    chain:r=>rebind(r,{subject:'eip155:12:'+addr('1')}),
    // Another subject keeps the operation id that was computed for the first.
    subject:r=>{r.binding.subject='eip155:11:'+addr('8');},
    operation:r=>{Object.assign(r.binding,{operationId:hex('6'),request:hex('6')});r.action.reference=hex('6');},
    request:r=>{r.binding.request=hex('6');},
    holder:r=>{r.binding.holder=r.binding.operationId;},
    name:r=>Object.assign(r.binding,{name:'sample.me',quoteDigest:hex('5')}),
    quote:r=>Object.assign(r.binding,{quoteDigest:hex('5')}),
    purpose:r=>{r.action.purpose='name.register';},
    enrol:r=>{r.action.operation='enrol';},
    registered:r=>{r.action.operation='registered';},
    reference:r=>{r.action.reference=hex('6');},
    issuer:r=>{r.action.issuer=addr('9');},
    intent:r=>{r.authorization.intentDigest=r.authorization.consentDigest;},
  };
  for(const [label,change] of Object.entries(changes)){
    const {env,state,request,now}=await nameFixture('member');
    change(request as unknown as R);
    // The custodian would approve this exact request; the shape alone refuses it.
    Object.assign(env.HOLDER_APPROVAL,{authorizeSigning:async(p:HolderProofRequest)=>({proofDigest:digest(p),validUntil:p.expiresAt})});
    await expect(signNameProof(env,request,now),label).rejects.toThrow('holder_proof_unavailable');
    expect(state.count,label).toBe(0);
  }
  // A member offer handle is the member station's, and a name proof takes no member operation.
  const offer=await nameFixture('member-offer');
  offer.request.action.reference='a'+crypto.randomUUID().slice(1);
  await expect(signNameProof(offer.env,offer.request,offer.now)).rejects.toThrow('holder_proof_unavailable');
  for(const patch of [{purpose:'estate.member'},{operation:'member'}]){
    const name=await nameFixture();
    Object.assign(name.request.action,patch);
    await expect(signNameProof(name.env,name.request,name.now)).rejects.toThrow('holder_proof_unavailable');
    expect(name.state.count).toBe(0);
  }
});
