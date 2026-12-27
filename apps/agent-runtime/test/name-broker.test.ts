// The naming station's evidence broker (ap-federation spec 464).
import {DatabaseSync} from 'node:sqlite';
import {expect,it,vi} from 'vitest';
import {LocalEs256Signer} from '@agenticprimitives/key-custody';
import {credentialDigestOf as digest,issueVcJwt,bitstringStatusEntries} from '@agenticprimitives/verifiable-credentials';
import {createNameBroker,issueBindings} from '../src/evidence/name-broker.js';
import {nameCaller} from '../src/evidence/email-workload.js';
import {evidenceLedger} from '../src/evidence/ledger.js';
import {nameFixture} from './name-holder-proof.test.js';

vi.mock('../src/evidence/managed-es256.js',()=>({createManagedEs256:()=>({
  kid:'synthetic',sign:async()=>new Uint8Array(64),
})}));
const uuid=()=>crypto.randomUUID();
const hex=(c:string,n=64)=>'0x'+c.repeat(n);
const parse=(jwt:string)=>JSON.parse(Buffer.from(jwt.split('.')[1]!,'base64url').toString());
const point=()=>{const {x,y}=LocalEs256Signer.generate().publicJwk();return {x:x!,y:y!,kty:'EC' as const,crv:'P-256' as const};};
async function setup(kind:Parameters<typeof nameFixture>[0]='registered',offered=true){
  const {now,site,pins:holder,request}=await nameFixture(kind);
  const did='did:web:'+new URL(holder.venue).hostname+':a:'+site.nameIssuer;
  const profile={account:holder.issuer,did,typeId:holder.venue+'/credentials/NameRegistered/1',
    keyId:'issuer-key:vc-jose:name-registered-v1' as const,publicKeyJwk:point(),context:{name:holder.venue+'/name'},
    rootDigest:digest({root:1}),frameworkDigest:digest({framework:2}),
    pins:{definitionDigest:digest({definition:1}),policyDigest:digest({policy:2})},lifetimeSeconds:86400,
    revocationList:holder.venue+'/revocation',suspensionList:holder.venue+'/suspension',tokenList:'token'};
  // The member type: the names issuer, key and lists; its own type, policy and lifetime.
  const member={...profile,typeId:holder.venue+'/credentials/EstateMember/1',context:{estate:holder.venue+'/estate'},
    rootDigest:digest({root:3}),pins:{definitionDigest:digest({definition:3}),policyDigest:digest({policy:4})},lifetimeSeconds:30*86400};
  const pins={baseUrl:'https://akcs.example.invalid',site,profile,...(offered?{member}:{}),holder,
    holderKeyId:uuid(),credentialKeyId:uuid(),vaultKeyId:uuid(),
    evidence:{issuer:'https://authority.example.invalid',audience:'evidence',managed:{clientId:uuid(),keyUrl:'fake',publicKeyJwk:point()}}};
  const db=new DatabaseSync(':memory:');
  const {consume}=evidenceLedger(db,true);
  const workload=vi.fn(async role=>({token:'synthetic-'+role,expiresAt:now()+30000}));
  const ports={now,consume,bind:issueBindings(db),workload};
  const broker=createNameBroker(pins,ports);
  return {broker,db,pins,member,ports,request,at:now(),workload};
}

it('uses the naming station\'s own custody callers',()=>{
  expect(nameCaller('holder')).toBe('ap1-name-holder-v1-holder');
  expect(nameCaller('vc')).toBe('commons-names-v1-vc');
  expect(nameCaller('data')).toBe('commons-names-vault-v1-data');
});

it('confines the vault to one exact wrapping key and binds holder approvals to one nonce',async()=>{
  const {broker,workload,db,pins,at,request}=await setup();
  const access={baseUrl:pins.baseUrl,keyId:pins.vaultKeyId,purpose:'vault-kek:'+pins.site.nameIssuer,
    tenantId:'commons-names-vault-v1',operation:'data-key-generate'};
  for(const patch of [{keyId:uuid()},{tenantId:'commons-email-vault-v1'},{purpose:'other'},{operation:'sign'}])
    await expect(broker('vault',{operation:'workload',access:{...access,...patch}},at+60000)).rejects.toThrow();
  expect(workload).not.toHaveBeenCalled();
  expect(await broker('vault',{operation:'workload',access},at+60000)).toMatchObject({...access,token:'synthetic-data'});
  const decision={proofDigest:digest(request),validUntil:request.expiresAt};
  const cmd={operation:'holder',release:{request,issuedAt:Math.floor(at/1000),proofDigest:decision.proofDigest},decision};
  await expect(broker('issuer',cmd,at+60000)).rejects.toThrow();
  await expect(broker('holder',{...cmd,decision:{...decision,proofDigest:digest({other:true})}},at+60000)).rejects.toThrow();
  const out=await broker('holder',cmd,at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({sub:request.binding.subject,venue:pins.holder.venue,
    digest:out.inputDigest,predicate_digest:decision.proofDigest});
  await expect(broker('holder',cmd,at+60000)).rejects.toThrow();
  // A mailbox operation has no schema here.
  await expect(broker('issuer',{operation:'receipt',reservation:{},receipt:{},decision:{}},at+60000)).rejects.toThrow();
  db.close();
});

async function nameCase(){
  const s=await setup();
  const {pins,at,request}=s;
  const {profile:p,site}=pins, start=Math.floor(at/1000);
  const {subject,holder,origin,estate,audience,validUntil,operationId,quoteDigest,name}=request.binding as Record<string,any>;
  const owner=subject.split(':')[2];
  const facts={operationId,quoteDigest,name,registry:hex('4',40),chainId:22,owner,epoch:0,blockNumber:'9',blockHash:hex('5'),
    transactionHash:hex('6'),logIndex:5,node:hex('7'),binding:'origin-act-v1',
    origin:{chainId:site.chainId,credits:hex('8',40),bridge:hex('9',40),transactionHash:hex('a'),blockNumber:'3',blockHash:hex('b'),
      paidLogIndex:2,message:hex('c')}};
  const observation={...facts,verification:{binding:hex('d'),finalizedBlockHash:hex('e'),finalizedBlockNumber:'12'}};
  const grant={decision:'match',checkedAt:start,freshUntil:start+30,leafDigest:digest({leaf:2}),
    path:[{subject,role:'accreditor'},{subject:p.account,role:'issuer'}]};
  const r={type:'NameRegistered',issuer:p.account,profileDigest:digest(p),grant,
    requestDigest:digest({subject,request:operationId,holder,origin,audience,estate,operationId,quoteDigest,name}),
    observation,observedAt:at,evidenceDigest:digest(facts),operationId,slots:{bitstring:1,token:0},offerRef:'a'+uuid().slice(1)};
  const decision={reservationDigest:digest(r),subject,validUntil,grantDigest:grant.leafDigest,freshUntil:at+30000,
    binding:{request:operationId,holder,estate,origin,audience}};
  const doc={'@context':['https://www.w3.org/ns/credentials/v2',p.context],id:'urn:uuid:'+r.offerRef,
    type:['VerifiableCredential',p.typeId],issuer:p.did,holder:subject,validFrom:new Date(start*1000).toISOString(),
    validUntil:new Date((start+p.lifetimeSeconds)*1000).toISOString(),credentialSubject:{name,epoch:0},
    credentialProfile:p.pins,credentialStatus:bitstringStatusEntries({index:1,revocationList:p.revocationList,suspensionList:p.suspensionList})};
  let claims:any;
  await expect(issueVcJwt(doc,{facet:{subjectAgent:site.nameIssuer as `0x${string}`,keyId:p.keyId,suite:'es256-vc-jose',
    publicKeyJwk:p.publicKeyJwk,credentialTypes:[p.typeId]},signer:{alg:'ES256',sign:vi.fn()},
    evidence:async c=>{claims=c;throw Error('prepared');}})).rejects.toThrow('prepared');
  const cmd={operation:'issue',reservation:r,claims,decision};
  return {...s,p,site,subject,validUntil,facts,observation,r,decision,claims,cmd};
}

it('rebuilds the exact Name Registered credential and refuses changed facts',async()=>{
  const {broker,db,pins,at,p,subject,validUntil,facts,observation,r,decision,claims,cmd}=await nameCase();
  const changed=(patch:object)=>{const reservation={...r,...patch};return {...cmd,reservation,decision:{...decision,reservationDigest:digest(reservation)}};};
  for(const change of [
    {...cmd,claims:{...claims,digest:digest({other:true})}},
    {...cmd,decision:{...decision,freshUntil:at}},
    // Another person, or the same address on another chain, is not the owner who paid.
    {...cmd,decision:{...decision,subject:p.account}},
    {...cmd,decision:{...decision,binding:{...decision.binding,estate:'other-home'}}},
    {...cmd,decision:{...decision,binding:{...decision.binding,holder:uuid()}}},
    changed({observation:{...observation,owner:hex('f',40)}}),
    changed({observation:{...observation,name:'other.me'}}),
    changed({observation:{...observation,origin:{...facts.origin,chainId:23}},evidenceDigest:digest({...facts,origin:{...facts.origin,chainId:23}})}),
    changed({offerRef:'e'+uuid().slice(1)}),
    changed({receiptRef:uuid()}),
  ]) await expect(broker('issuer',change,at+60000)).rejects.toThrow();
  const out=await broker('issuer',cmd,at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({issuer_key_id:p.keyId,digest:claims.digest,credential_type:p.typeId});
  expect(out.audience).toBe(p.keyId);
  // An enrolment that failed is retried under a later proof. The reservation
  // is unchanged, so the same document is approved again and no other is.
  const later={...cmd,decision:{...decision,validUntil:validUntil-1000}};
  expect(parse((await broker('issuer',later,at+60000)).evidenceToken)).toMatchObject({digest:claims.digest,credential_type:p.typeId});
  expect(issueBindings(db)('name-issue:'+decision.reservationDigest,digest(claims))).toBe(true);
  expect(issueBindings(db)('name-issue:'+decision.reservationDigest,digest({...claims,digest:digest({other:true})}))).toBe(false);
  // A names reservation is not signed under the member profile.
  const {member}=pins;
  await expect(broker('issuer',changed({profileDigest:digest(member!)}),at+60000)).rejects.toThrow();
  await expect(broker('issuer',changed({type:'EstateMember'}),at+60000)).rejects.toThrow();
  await expect(broker('issuer',changed({type:'Other'}),at+60000)).rejects.toThrow();
  db.close();
});

async function memberCase(offered=true){
  const s=await setup('member',offered);
  const {pins,member:m,at,request}=s, {site}=pins, start=Math.floor(at/1000);
  const {subject,holder,origin,estate,audience,validUntil,operationId}=request.binding as Record<string,any>;
  const facts={binding:'estate-attestation-v1',operationId,subject,estate,origin,audience};
  const observation={...facts,verification:{binding:'estate-attestation-v1'}};
  const grant={decision:'match',checkedAt:start,freshUntil:start+30,leafDigest:digest({leaf:3}),
    path:[{subject,role:'accreditor'},{subject:m.account,role:'issuer'}]};
  const r={type:'EstateMember',issuer:m.account,profileDigest:digest(m),grant,
    requestDigest:digest({subject,request:operationId,holder,origin,audience,estate,operationId}),
    observation,observedAt:at,evidenceDigest:digest(facts),operationId,slots:{bitstring:2,token:1},offerRef:'b'+uuid().slice(1)};
  const decision={reservationDigest:digest(r),subject,validUntil,grantDigest:grant.leafDigest,freshUntil:at+30000,
    binding:{request:operationId,holder,estate,origin,audience}};
  const prepare=async(reservation:Record<string,any>,subjectOf:object,agent=subject)=>{
    const doc={'@context':['https://www.w3.org/ns/credentials/v2',m.context],id:'urn:uuid:'+reservation.offerRef,
      type:['VerifiableCredential',m.typeId],issuer:m.did,holder:agent,validFrom:new Date(start*1000).toISOString(),
      validUntil:new Date((start+m.lifetimeSeconds)*1000).toISOString(),credentialSubject:'estate' in subjectOf?{id:agent,...subjectOf}:subjectOf,
      credentialProfile:m.pins,credentialStatus:bitstringStatusEntries({index:reservation.slots.bitstring,
        revocationList:m.revocationList,suspensionList:m.suspensionList})};
    let claims:any;
    await expect(issueVcJwt(doc,{facet:{subjectAgent:site.nameIssuer as `0x${string}`,keyId:m.keyId,suite:'es256-vc-jose',
      publicKeyJwk:m.publicKeyJwk,credentialTypes:[m.typeId]},signer:{alg:'ES256',sign:vi.fn()},
      evidence:async c=>{claims=c;throw Error('prepared');}})).rejects.toThrow('prepared');
    return claims;
  };
  const claims=await prepare(r,{estate,origin});
  const cmd={operation:'issue',reservation:r,claims,decision};
  return {...s,m,facts,observation,r,decision,claims,cmd,prepare,binding:request.binding as Record<string,any>};
}

it('rebuilds the exact member credential from its own site and refuses changed facts',async()=>{
  const {broker,db,pins,m,at,facts,observation,r,decision,claims,cmd,prepare,binding}=await memberCase();
  const {profile:p,site}=pins, {subject,holder,validUntil}=binding;
  expect(m.lifetimeSeconds).toBe(2592000);
  const changed=(patch:object)=>{const reservation={...r,...patch};return {...cmd,reservation,decision:{...decision,reservationDigest:digest(reservation)}};};
  // A reservation that is consistent with itself, for facts this site did not pin.
  const other=(patch:Record<string,string>,chain=false)=>{
    const f={...facts,...patch};
    f.operationId=digest({type:'estate.member.v1',subject:f.subject,estate:f.estate,origin:f.origin});
    const reservation={...r,operationId:f.operationId,evidenceDigest:digest(f),observation:{...f,verification:observation.verification},
      requestDigest:digest({subject:f.subject,request:f.operationId,holder,origin:f.origin,audience:f.audience,estate:f.estate,operationId:f.operationId})};
    return {...cmd,reservation,decision:{...decision,reservationDigest:digest(reservation),subject:f.subject,
      binding:{request:f.operationId,holder,estate:f.estate,origin:f.origin,audience:f.audience}}};
  };
  const elsewhere=other({estate:'other-home'});
  // These carry the claims of the very document the broker would rebuild, so only the fact refuses them.
  const mine={estate:site.estate,origin:site.origin};
  const exact=async(c:{reservation:Record<string,any>;decision:{subject:string}})=>({...c,claims:await prepare(c.reservation,mine,c.decision.subject)});
  const cases:Record<string,object>={
    claims:{...cmd,claims:{...claims,digest:digest({other:true})}},
    stale:{...cmd,decision:{...decision,freshUntil:at}},
    // The approved subject is not the one the estate attested.
    subject:{...cmd,decision:{...decision,subject:p.account}},
    holder:{...cmd,decision:{...decision,binding:{...decision.binding,holder:uuid()}}},
    'decision estate':{...cmd,decision:{...decision,binding:{...decision.binding,estate:'other-home'}}},
    estate:elsewhere,
    origin:other({origin:'https://other.example.invalid'}),
    audience:other({audience:hex('f',40)}),
    // The same address on another chain is not this estate's agent.
    chain:await exact(other({subject:'eip155:12:'+subject.split(':')[2]})),
    // The holder handle is not the request it answers.
    'holder is request':(()=>{const c=changed({requestDigest:digest({subject,request:r.operationId,holder:r.operationId,origin:site.origin,
      audience:site.audience,estate:site.estate,operationId:r.operationId})});
      return {...c,decision:{...c.decision,binding:{...decision.binding,holder:r.operationId}}};})(),
    // The estate named in the credential is this site's even when only the reservation moved.
    'observed estate':changed({observation:{...observation,estate:'other-home'},evidenceDigest:digest({...facts,estate:'other-home'})}),
    'observed subject':changed({observation:{...observation,subject:p.account},evidenceDigest:digest({...facts,subject:p.account})}),
    // An operation id nobody recomputed.
    operation:changed({operationId:hex('6'),observation:{...observation,operationId:hex('6')},evidenceDigest:digest({...facts,operationId:hex('6')}),
      requestDigest:digest({subject,request:hex('6'),holder,origin:site.origin,audience:site.audience,estate:site.estate,operationId:hex('6')})}),
    'reserved operation':changed({operationId:hex('6')}),
    request:{...cmd,decision:{...decision,binding:{...decision.binding,request:hex('6')}}},
    evidence:changed({evidenceDigest:digest({...facts,extra:1})}),
    'extra fact':changed({observation:{...observation,name:'sample.me'}}),
    'no verification':changed({observation:facts}),
    'agent chain':changed({observation:{...observation,verification:{binding:'estate-attestation-v1',agent:{chainId:12,factory:hex('4',40),
      custodyEpoch:0,finalizedBlockHash:hex('5'),finalizedBlockNumber:'9'}}}}),
    'name request digest':changed({requestDigest:digest({subject,request:r.operationId,holder,origin:site.origin,audience:site.audience,
      estate:site.estate,operationId:r.operationId,quoteDigest:hex('5'),name:'sample.me'})}),
    'email offer':await exact(changed({offerRef:'e'+uuid().slice(1)})),
    'name offer':await exact(changed({offerRef:'a'+uuid().slice(1)})),
    // A member reservation is not signed under the names profile or type.
    'names profile':changed({profileDigest:digest(p)}),
    'names type':changed({type:'NameRegistered'}),
    'unknown type':changed({type:'Other'}),
    issuer:changed({issuer:subject}),
    grant:changed({grant:{...r.grant,path:[r.grant.path[1],{subject:m.account,role:'accreditor'}]}}),
    leaf:{...cmd,decision:{...decision,grantDigest:digest({leaf:2})}},
    late:{...cmd,decision:{...decision,validUntil:at+3600001}},
  };
  for(const [label,change] of Object.entries(cases)) await expect(broker('issuer',change,at+60000),label).rejects.toThrow();
  // The other estate's own document would have verified against these claims.
  const foreign=await prepare(elsewhere.reservation,{estate:'other-home',origin:site.origin});
  await expect(broker('issuer',{...elsewhere,claims:foreign},at+60000)).rejects.toThrow();
  // A names document for this reservation is not what the broker rebuilds.
  await expect(broker('issuer',{...cmd,claims:await prepare(r,{name:'sample.me',epoch:0})},at+60000)).rejects.toThrow();
  await expect(broker('holder',cmd,at+60000)).rejects.toThrow();
  const out=await broker('issuer',cmd,at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({issuer_key_id:m.keyId,digest:claims.digest,credential_type:m.typeId});
  expect(m.typeId).not.toBe(p.typeId);
  expect(out.audience).toBe(p.keyId);
  // A second proof with another validity meets the same reservation and the same document.
  const later={...cmd,decision:{...decision,validUntil:validUntil-1000,freshUntil:at+20000}};
  expect(parse((await broker('issuer',later,at+60000)).evidenceToken)).toMatchObject({digest:claims.digest,credential_type:m.typeId});
  expect(issueBindings(db)('name-issue:'+decision.reservationDigest,digest({...claims,digest:digest({other:true})}))).toBe(false);
  db.close();
});

it('approves a reservation again only for the document it first approved',async()=>{
  for(const kind of ['member','registered'] as const){
    const {db,pins,ports,cmd,claims,at}=kind==='member'?await memberCase():await nameCase();
    // Another document was recorded for this reservation: nothing is signed for it again.
    const key='name-issue:'+cmd.decision.reservationDigest;
    expect(ports.bind(key,digest({...claims,digest:digest({first:true})}))).toBe(true);
    await expect(createNameBroker(pins,ports)('issuer',cmd,at+60000),kind).rejects.toThrow();
    expect(ports.bind(key,digest(claims))).toBe(false);
    db.close();
  }
});

it('offers no member credential without a member profile, and names are unaffected',async()=>{
  const {broker,cmd,at,db,request,pins}=await memberCase(false);
  expect('member' in pins).toBe(false);
  await expect(broker('issuer',cmd,at+60000)).rejects.toThrow();
  // The holder key signs no member proof here either.
  const decision={proofDigest:digest(request),validUntil:request.expiresAt};
  await expect(broker('holder',{operation:'holder',release:{request,issuedAt:Math.floor(at/1000),proofDigest:decision.proofDigest},decision},at+60000)).rejects.toThrow();
  const names=await setup('registered',false);
  const d={proofDigest:digest(names.request),validUntil:names.request.expiresAt};
  const out=await names.broker('holder',{operation:'holder',release:{request:names.request,issuedAt:Math.floor(names.at/1000),proofDigest:d.proofDigest},decision:d},names.at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({predicate_digest:d.proofDigest});
  db.close(); names.db.close();
});

it('signs a member holder proof when the member profile is pinned, and refuses a profile that is not the names issuer\'s',async()=>{
  const {broker,db,request,at,pins,ports,member}=await setup('member');
  const decision={proofDigest:digest(request),validUntil:request.expiresAt};
  const out=await broker('holder',{operation:'holder',release:{request,issuedAt:Math.floor(at/1000),proofDigest:decision.proofDigest},decision},at+60000);
  expect(parse(out.evidenceToken)).toMatchObject({sub:request.binding.subject,predicate_digest:decision.proofDigest});
  for(const patch of [{typeId:pins.profile.typeId},{did:pins.profile.did+':other'},{publicKeyJwk:point()},
    {pins:{...member.pins,policyDigest:pins.profile.pins.policyDigest}},{tokenList:'other'},{lifetimeSeconds:30*86400+1},
    {revocationList:pins.holder.venue+'/other'},{frameworkDigest:digest({framework:9})}])
    expect(()=>createNameBroker({...pins,member:{...member,...patch}},ports)).toThrow();
  db.close();
});

