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
