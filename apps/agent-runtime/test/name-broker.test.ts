// The naming station's evidence broker (ap-federation spec 464).
import {DatabaseSync} from 'node:sqlite';
import {expect,it,vi} from 'vitest';
import {LocalEs256Signer} from '@agenticprimitives/key-custody';
import {credentialDigestOf as digest,issueVcJwt,bitstringStatusEntries} from '@agenticprimitives/verifiable-credentials';
import {createNameBroker} from '../src/evidence/name-broker.js';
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
async function setup(){
  const {now,site,pins:holder,request}=await nameFixture();
  const did='did:web:'+new URL(holder.venue).hostname+':a:'+site.nameIssuer;
  const profile={account:holder.issuer,did,typeId:holder.venue+'/credentials/NameRegistered/1',
    keyId:'issuer-key:vc-jose:name-registered-v1' as const,publicKeyJwk:point(),context:{name:holder.venue+'/name'},
    rootDigest:digest({root:1}),frameworkDigest:digest({framework:2}),
    pins:{definitionDigest:digest({definition:1}),policyDigest:digest({policy:2})},lifetimeSeconds:86400,
    revocationList:holder.venue+'/revocation',suspensionList:holder.venue+'/suspension',tokenList:'token'};
  const pins={baseUrl:'https://akcs.example.invalid',site,profile,holder,
    holderKeyId:uuid(),credentialKeyId:uuid(),vaultKeyId:uuid(),
    evidence:{issuer:'https://authority.example.invalid',audience:'evidence',managed:{clientId:uuid(),keyUrl:'fake',publicKeyJwk:point()}}};
  const db=new DatabaseSync(':memory:');
  const {consume}=evidenceLedger(db,true);
  const workload=vi.fn(async role=>({token:'synthetic-'+role,expiresAt:now()+30000}));
  const broker=createNameBroker(pins,{now,consume,workload});
  return {broker,db,pins,request,at:now(),workload};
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

it('rebuilds the exact Name Registered credential and refuses changed facts',async()=>{
  const {broker,db,pins,at,request}=await setup();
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
    requestDigest:digest({subject,request:operationId,holder,origin,audience,estate,validUntil,operationId,quoteDigest,name}),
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
  await expect(broker('issuer',cmd,at+60000)).rejects.toThrow();
  db.close();
});
