// Consent for a name proof, run the way the installation runs it: the Home
// command opens one consent in the owner object, the private holder redeems
// it, the custodian signs once, and the issuer may inspect the signed proof.
import {expect,it} from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { createFederatedHolderBinding, issuerIntent, type HolderProofRequest } from '../src/federated-holder.js';
import { NameAccess, type NameAccessRequest, type NameEnrolment } from '../src/federated-name-access.js';
import { nameSigningInput, verifyNameProof } from '../src/name-holder-proof.js';

const addr=(n:string)=>'0x'+n.repeat(40);
const hex=(n:string)=>'0x'+n.repeat(64);
const operationId=hex('4');
function setup() {
  const key=LocalEs256Signer.generate();
  const {x,y}=key.publicJwk();
  const publicKeyJwk={x:x!,y:y!,kty:'EC' as const,crv:'P-256' as const};
  const site={origin:'https://home.example.invalid',estate:'test-home',chainId:11,audience:addr('2'),nameIssuer:addr('3')};
  const pins={issuer:'eip155:22:'+site.nameIssuer,kid:'name-holder:example',venue:'https://names.example.invalid',publicKeyJwk};
  const scope={subject:'eip155:11:'+addr('1'),estate:site.estate,origin:site.origin,audience:site.audience};
  const actor={kind:'eoa' as const,address:addr('5') as `0x${string}`};
  const state={at:1_800_000_000_000,custody:true,epoch:1,record:{operationId,quoteDigest:hex('6'),name:'sample.me',
    holder:crypto.randomUUID()} as NameEnrolment|null,signed:[] as HolderProofRequest[]};
  const now=()=>state.at;
  const access=new NameAccess();
  const run=(input:NameAccessRequest)=>access.run(site.nameIssuer,scope,input,{
    custody:async()=>state.custody,
    custodyDigest:()=>digest({type:'custody',account:scope.subject,epoch:state.epoch}),
    enrolment:async id=>id===operationId?state.record:null,
  },now) as Promise<any>;
  const verifier={HOLDER_SITE:JSON.stringify(site),HOLDER_KEY:JSON.stringify(pins)};
  const holder=createFederatedHolderBinding({
    scope:{estate:site.estate,origin:site.origin,audience:site.audience},
    issuers:{EmailVerified:addr('9'),NameRegistered:site.nameIssuer},now,
    vault:{read:async()=>null,compareAndSet:async()=>false},
    // The estate's session port routes `home.<account>.<ticket>` to that account's object.
    verifySession:async reference=>(await run({action:'redeem',reference:reference.split('.')[2]!}).catch(()=>null))?.owner??null,
    hasCustody:async owner=>(await run({action:'custody',owner})).authorized===true,
    authorize:async(owner,intent,nonce)=>(await run({action:'authorize',owner,intent,nonce})).authorization,
    enrolment:{read:async(_,id)=>(await run({action:'enrolment',owner:principal!,operationId:id})).enrolment},
    async sign(request) {
      // The signer asks the owner object, which approves this exact proof once.
      const approval=await run({action:'sign',proof:request});
      expect(approval).toEqual({proofDigest:digest(request),validUntil:request.expiresAt});
      state.signed.push(request);
      const input=nameSigningInput(site,pins,request,Math.floor(state.at/1000),state.at);
      return input+'.'+Buffer.from(await key.sign(new TextEncoder().encode(input))).toString('base64url');
    },
    verify:(proof,request)=>verifyNameProof(verifier,proof,request,now),
  });
  let principal:any;
  async function prove(command:{operation:string;reference:string}) {
    const intent=issuerIntent(scope,{...scope,purpose:'name.register',operationId,...command},
      {EmailVerified:addr('9'),NameRegistered:site.nameIssuer});
    const {reference}=await run({action:'consent',actor,validUntil:state.at+30_000,intent});
    // The holder's own redeem is the only one. Capture the principal it returns for the enrolment read.
    const original=access.run.bind(access);
    access.run=async(...args)=>{
      const out:any=await original(...args);
      if(args[2].action==='redeem')principal=out.owner;
      return out;
    };
    const response=await holder.fetch(new Request('https://holder.internal/proof',{method:'POST',redirect:'manual',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({session:reference,scope:{...scope,purpose:'name.register',operationId,...command}})}));
    access.run=original;
    return response.status===200?(await response.json() as {proof:string}).proof:null;
  }
  return {prove,run,state,scope,site,actor,verifier,now};
}

it('gives one signed proof per consent, bound to the recorded enrolment and live custody',async()=>{
  const f=setup();
  for(const command of [{operation:'enrol',reference:operationId},{operation:'registered',reference:operationId},
      {operation:'offer',reference:crypto.randomUUID()}]){
    const proof=await f.prove(command);
    expect(proof).toBeTruthy();
    const request=f.state.signed.at(-1)!;
    expect(request.action).toEqual({...command,purpose:'name.register',issuer:f.site.nameIssuer});
    expect(request.binding).toMatchObject({...f.scope,operationId,request:operationId,name:'sample.me',quoteDigest:hex('6')});
    expect(request.expiresAt-f.state.at).toBeLessThanOrEqual(30_000);
    // The issuer's authority may inspect the signed proof, and only that proof.
    expect(await f.run({action:'inspect',proof:request})).toEqual({proofDigest:digest(request),validUntil:request.expiresAt});
    await expect(f.run({action:'inspect',proof:{...request,nonce:crypto.randomUUID()}})).rejects.toThrow();
    await expect(f.run({action:'sign',proof:request})).rejects.toThrow();
  }
  expect(f.state.signed).toHaveLength(3);
});

it('refuses without custody, without a recorded enrolment, after a custody change or for another issuer',async()=>{
  const command={operation:'registered',reference:operationId};
  let f=setup();
  f.state.custody=false;
  await expect(f.prove(command)).rejects.toThrow();
  f=setup();
  f.state.record=null;
  expect(await f.prove(command)).toBeNull();
  f=setup();
  f.state.record={...f.state.record!,operationId:hex('7')};
  expect(await f.prove(command)).toBeNull();
  // A proof signed before a custody change can no longer be inspected.
  f=setup();
  expect(await f.prove(command)).toBeTruthy();
  const request=f.state.signed[0]!;
  f.state.epoch=2;
  await expect(f.run({action:'inspect',proof:request})).rejects.toThrow();
  f.state.epoch=1;
  f.state.at=request.expiresAt;
  await expect(f.run({action:'inspect',proof:request})).rejects.toThrow();
  // A consent is for name proofs to the pinned issuer only.
  f=setup();
  const mailbox={scope:f.scope,operation:'proof' as const,action:{issuer:f.site.nameIssuer,purpose:'email.connect' as const,operation:'send' as const},
    connection:{holder:'a'.repeat(22),request:'b'.repeat(22),mailboxVersion:'c'.repeat(22)}};
  await expect(f.run({action:'consent',actor:f.actor,validUntil:f.state.at+30_000,intent:mailbox})).rejects.toThrow();
  expect(f.state.signed).toHaveLength(0);
});
