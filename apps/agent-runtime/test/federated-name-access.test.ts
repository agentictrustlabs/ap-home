// Consent for a name proof, run the way the installation runs it: the Home
// command opens one consent in the owner object, the private holder redeems
// it, the custodian signs once, and the issuer may inspect the signed proof.
import {expect,it} from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { createFederatedHolderBinding, issuerIntent, memberOperation, type HolderProofRequest } from '../src/federated-holder.js';
import { NameAccess, type NameAccessRequest, type NameEnrolment } from '../src/federated-name-access.js';
import { nameSigningInput, verifyNameProof } from '../src/name-holder-proof.js';

const addr=(n:string)=>'0x'+n.repeat(40);
const hex=(n:string)=>'0x'+n.repeat(64);
const operationId=hex('4');
function setup(memberOffered=true) {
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
  let slow=0;
  const run=(input:NameAccessRequest)=>access.run(site.nameIssuer,scope,input,{
    custody:async()=>{if(slow)await new Promise(r=>setTimeout(r,slow));return state.custody;},
    custodyDigest:()=>digest({type:'custody',account:scope.subject,epoch:state.epoch}),
  },now,memberOffered?site.nameIssuer:undefined) as Promise<any>;
  const verifier={HOLDER_SITE:JSON.stringify(site),HOLDER_KEY:JSON.stringify(pins)};
  const holder=createFederatedHolderBinding({
    scope:{estate:site.estate,origin:site.origin,audience:site.audience},
    issuers:{EmailVerified:addr('9'),NameRegistered:site.nameIssuer,EstateMember:site.nameIssuer},now,
    membership:{read:async(_,id,owner)=>(await run({action:'membership',owner,operationId:id})).membership},
    vault:{read:async()=>null,compareAndSet:async()=>false},
    // The estate's session port routes `home.<account>.<ticket>` to that account's object.
    verifySession:async reference=>(await run({action:'redeem',reference:reference.split('.')[2]!}).catch(()=>null))?.owner??null,
    hasCustody:async owner=>(await run({action:'custody',owner})).authorized===true,
    authorize:async(owner,intent,nonce)=>(await run({action:'authorize',owner,intent,nonce})).authorization,
    enrolment:{read:async(_,id,owner)=>(await run({action:'enrolment',owner,operationId:id})).enrolment},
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
  async function prove(command:{operation:string;reference:string}) {
    const intent=issuerIntent(scope,{...scope,purpose:'name.register',operationId,...command},
      {EmailVerified:addr('9'),NameRegistered:site.nameIssuer});
    const {reference}=await run({action:'consent',actor,validUntil:state.at+30_000,intent,enrolment:state.record!});
    const response=await holder.fetch(new Request('https://holder.internal/proof',{method:'POST',redirect:'manual',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({session:reference,scope:{...scope,purpose:'name.register',operationId,...command}})}));
    return response.status===200?(await response.json() as {proof:string}).proof:null;
  }
  // The estate's member attestation: the same holder, its own purpose and record.
  const memberId=memberOperation(scope);
  const member={record:{operationId:memberId,holder:crypto.randomUUID()} as {operationId:string;holder:string}|null};
  async function proveMember(command:{operation:string;reference:string},at=scope) {
    const body={...at,purpose:'estate.member',operationId:memberId,...command};
    const intent=issuerIntent(scope,{...scope,purpose:'estate.member',operationId:memberId,...command},
      {EmailVerified:addr('9'),EstateMember:site.nameIssuer});
    const {reference}=await run({action:'consent',actor,validUntil:state.at+30_000,intent,membership:member.record!});
    const response=await holder.fetch(new Request('https://holder.internal/proof',{method:'POST',redirect:'manual',
      headers:{'content-type':'application/json'},body:JSON.stringify({session:reference,scope:body})}));
    return response.status===200?(await response.json() as {proof:string}).proof:null;
  }
  return {prove,proveMember,member,memberId,run,state,scope,site,actor,verifier,now,slowCustody:(ms:number)=>{slow=ms;}};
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

// Ring 0 spec 466 L49. The owner's object no longer runs these one at a time.
it('uses a consent once at every step when its calls overlap',async()=>{
  const f=setup();
  const command={operation:'registered',reference:operationId};
  const intent=issuerIntent(f.scope,{...f.scope,purpose:'name.register',operationId,...command},
    {EmailVerified:addr('9'),NameRegistered:f.site.nameIssuer});
  const consent=()=>f.run({action:'consent',actor:f.actor,validUntil:f.state.at+30_000,intent,enrolment:f.state.record!});
  f.slowCustody(5);
  const won=async(calls:Promise<unknown>[])=>(await Promise.allSettled(calls)).filter(r=>r.status==='fulfilled').map(r=>(r as PromiseFulfilledResult<any>).value);
  // Two consents given together are two tickets.
  const [one,two]=await Promise.all([consent(),consent()]);
  expect(one.reference).not.toBe(two.reference);
  const redeem=()=>f.run({action:'redeem',reference:one.reference.split('.')[2]!});
  const redeemed=await won([redeem(),redeem(),redeem()]);
  expect(redeemed).toHaveLength(1);
  const {owner}=redeemed[0];
  const nonces=[crypto.randomUUID(),crypto.randomUUID()];
  const asked=await Promise.allSettled(nonces.map(nonce=>f.run({action:'authorize',owner,intent,nonce})));
  expect(asked.map(a=>a.status).sort()).toEqual(['fulfilled','rejected']);
  const at=asked.findIndex(a=>a.status==='fulfilled'),{authorization}=(asked[at] as PromiseFulfilledResult<any>).value;
  const {name,quoteDigest,holder,validUntil}=(await f.run({action:'enrolment',owner,operationId})).enrolment;
  const proof={action:(intent as any).action,binding:{...f.scope,operationId,request:operationId,name,quoteDigest,holder,validUntil},
    authorization,expiresAt:authorization.validUntil,nonce:nonces[at]!} as HolderProofRequest;
  expect(await won([1,2,3].map(()=>f.run({action:'sign',proof})))).toHaveLength(1);
  // Custody lost, or the time up, while the answer was on its way: refused.
  const late=f.run({action:'inspect',proof});
  f.state.at+=30_000;
  await expect(late).rejects.toThrow();
});

it('answers a proof question while another write of the same person is running, and only in-Worker callers',async()=>{
  const {InteractionsDO}=await import('../src/interactions-do.js');
  const stored=new Map<string,unknown>();
  const me=addr('1'),origin='https://home.example.invalid';
  const object=new InteractionsDO({storage:{get:async(k:string)=>stored.get(k),put:async(k:string,v:unknown)=>{stored.set(k,v);},
    delete:async(k:string)=>stored.delete(k)}} as unknown as DurableObjectState,{
    CHAIN_ID:'11',ESTATE_ID:'test-home',FEDERATED_HOME_ORIGIN:origin,ALLOWED_ORIGINS:origin,A2A_INTERNAL_MARKER:'in-worker',
    FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience:addr('2'),profiles:{NameRegistered:{account:'eip155:22:'+addr('3')}}}),
  } as never);
  const inside=object as unknown as {serialize(f:()=>Promise<unknown>):Promise<unknown>;holderName:{run():Promise<unknown>}};
  inside.holderName={run:async()=>({authorized:true})};
  let finish=()=>{};
  const write=inside.serialize(()=>new Promise<void>(r=>{finish=r;}));
  const ask=(marker:string)=>object.fetch(new Request('https://do.test/interactions/'+me+'/internal.holder.name',{method:'POST',
    headers:{'x-ap-internal':marker},body:'{}'}));
  const answered=await Promise.race([ask('in-worker'),new Promise<null>(r=>setTimeout(()=>r(null),1000))]);
  finish();await write;
  expect(await answered?.json()).toEqual({ok:true,authorized:true});
  expect((await ask('other')).status).toBe(403);
});

it('refuses without custody, without a recorded enrolment, after a custody change or for another issuer',async()=>{
  const command={operation:'registered',reference:operationId};
  let f=setup();
  f.state.custody=false;
  await expect(f.prove(command)).rejects.toThrow();
  for(const record of [null,{operationId:hex('7')},{name:'Sample.me'},{holder:operationId},{extra:1}]){
    f=setup();
    f.state.record=record&&{...f.state.record!,...record} as NameEnrolment;
    await expect(f.prove(command)).rejects.toThrow();
  }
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
  await expect(f.run({action:'consent',actor:f.actor,validUntil:f.state.at+30_000,intent:mailbox,enrolment:f.state.record!})).rejects.toThrow();
  expect(f.state.signed).toHaveLength(0);
});

it('attests membership once per consent, over the saved handle and the recomputed operation',async()=>{
  const f=setup();
  expect(f.memberId).toBe(digest({type:'estate.member.v1',subject:f.scope.subject,estate:f.scope.estate,origin:f.scope.origin}));
  const offerRef='b'+crypto.randomUUID().slice(1);
  let first:HolderProofRequest|undefined;
  for(const command of [{operation:'member',reference:f.memberId},{operation:'member',reference:f.memberId},{operation:'offer',reference:offerRef}]){
    expect(await f.proveMember(command)).toBeTruthy();
    const request=f.state.signed.at(-1)!;
    expect(request.action).toEqual({...command,purpose:'estate.member',issuer:f.site.nameIssuer});
    expect(Object.keys(request.binding).sort().join(' ')).toBe('audience estate holder operationId origin request subject validUntil');
    expect(request.binding).toMatchObject({...f.scope,operationId:f.memberId,request:f.memberId,holder:f.member.record!.holder});
    expect(await f.run({action:'inspect',proof:request})).toEqual({proofDigest:digest(request),validUntil:request.expiresAt});
    await expect(f.run({action:'sign',proof:request})).rejects.toThrow();
    // A later proof differs only in what one proof may differ in.
    if(first&&command.operation==='member'){
      expect(request.binding).toEqual({...first.binding,validUntil:request.binding.validUntil});
      expect(request.binding.validUntil).not.toBe(first.binding.validUntil);
      expect(request.nonce).not.toBe(first.nonce);
    }
    first??=request;
    f.state.at+=1000;
  }
  expect(f.state.signed).toHaveLength(3);
});

it('refuses a member consent without custody, where the type is not offered, or over any other record or operation',async()=>{
  const command={operation:'member',reference:''};
  let f=setup();
  f.state.custody=false;
  await expect(f.proveMember({...command,reference:f.memberId})).rejects.toThrow();
  f=setup(false);
  await expect(f.proveMember({...command,reference:f.memberId})).rejects.toThrow();
  for(const record of [null,{operationId:hex('7')},{holder:f.memberId},{extra:1},{name:'sample.me',quoteDigest:hex('6')}]){
    f=setup();
    f.member.record=record&&{...f.member.record!,...record};
    await expect(f.proveMember({...command,reference:f.memberId})).rejects.toThrow();
  }
  // Another estate, origin, audience or subject: the operation is no longer this scope's.
  for(const other of [{estate:'other-home'},{origin:'https://other.example.invalid'},{audience:addr('8')},{subject:'eip155:11:'+addr('7')}]){
    f=setup();
    expect(await f.proveMember({...command,reference:f.memberId},{...f.scope,...other})).toBeNull();
  }
  // An operation that is not the recomputed one, and a handle that is not the issuer's member reference.
  f=setup();
  expect(()=>issuerIntent(f.scope,{...f.scope,purpose:'estate.member',operationId,operation:'member',reference:operationId},
    {EmailVerified:addr('9'),EstateMember:f.site.nameIssuer})).toThrow();
  await expect(f.proveMember({operation:'offer',reference:crypto.randomUUID().replace(/^./,'a')})).rejects.toThrow();
  await expect(f.proveMember({operation:'registered',reference:f.memberId})).rejects.toThrow();
  expect(f.state.signed).toHaveLength(0);
});

it('keeps name and member consents apart in both directions',async()=>{
  const f=setup();
  const intents={EmailVerified:addr('9'),NameRegistered:f.site.nameIssuer,EstateMember:f.site.nameIssuer};
  const consent=(intent:ReturnType<typeof issuerIntent>,record:object)=>
    f.run({action:'consent',actor:f.actor,validUntil:f.state.at+30_000,intent,...record} as NameAccessRequest);
  const name=issuerIntent(f.scope,{...f.scope,purpose:'name.register',operationId,operation:'registered',reference:operationId},intents);
  const member=issuerIntent(f.scope,{...f.scope,purpose:'estate.member',operationId:f.memberId,operation:'member',reference:f.memberId},intents);
  // A name intent cannot be opened with a membership, nor a member intent with an enrolment.
  await expect(consent(name,{membership:f.member.record})).rejects.toThrow();
  await expect(consent(name,{membership:{operationId,holder:crypto.randomUUID()}})).rejects.toThrow();
  await expect(consent(member,{enrolment:f.state.record})).rejects.toThrow();
  await expect(consent(member,{enrolment:f.state.record,membership:f.member.record})).rejects.toThrow();
  // A name consent, redeemed, authorizes no member command and reads no membership.
  const {reference}=await consent(name,{enrolment:f.state.record});
  const {owner}=await f.run({action:'redeem',reference:reference.split('.')[2]!});
  await expect(f.run({action:'authorize',owner,intent:member,nonce:crypto.randomUUID()})).rejects.toThrow();
  await expect(f.run({action:'membership',owner,operationId:f.memberId})).rejects.toThrow();
  // A signed name proof relabelled as a member proof is not the approved one.
  expect(await f.prove({operation:'registered',reference:operationId})).toBeTruthy();
  const signed=f.state.signed[0]!;
  await expect(f.run({action:'inspect',proof:{...signed,action:{...signed.action,purpose:'estate.member'}}})).rejects.toThrow();
  expect(f.state.signed).toHaveLength(1);
});
