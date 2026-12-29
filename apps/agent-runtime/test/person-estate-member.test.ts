// All four controller types exercise the owner gate, one-use challenge,
// issuer handoff, real signed Open Badge, both status lists and re-verification.
// Only the external account reader, issuer keys and storage are fixtures.
import { DatabaseSync } from 'node:sqlite';
import { it, expect, vi, onTestFinished } from 'vitest';
import { encodeFunctionData, keccak256, toHex, zeroHash, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import { buildMessage } from '@agenticprimitives/connect-auth/siwe';
import { bitstringStatusEntries,buildStatusListCredential,createStatusBitstring,encodeStatusList,
  issueVcJwt,setStatusBit,type IssueVcJwtOptions } from '@agenticprimitives/verifiable-credentials';
import { HOME_SIWE_STATEMENT, type PrivateAgentProof } from '@ap-home/shared/private-agent';
import { reservedTerms,reservedOperation, type MemberCommand } from '@ap-home/shared/person-access';
import { estateCredentialType } from '../src/estate-credential-types.js';
import { createEstateCredentialVerifier } from '../src/estate-membership.js';
import { runEstateMember } from '../src/person-estate-member.js';
import { settings } from '../src/private-agent-ap1.js';
import { createPrivateAgentGate, type PrivateAgentPorts } from '../src/private-agent-gate.js';
import { decodeReserved,verifiedReservedControl } from '../src/reserved-evidence.js';
import { testMembershipSql } from './organization-member-sql.js';
import { softwarePasskey } from './helpers/reserved-passkey.js';

const rand = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const chainId = settings.chainId, iss = settings.issuer, agent = ('0x'+'ac'.repeat(20)) as Hex;
const issuerDid = 'did:web:' + new URL(iss).host + ':a:' + reservedTerms.issuer;
const expected = { issuerDid, member:agent, homeOrigin:iss, chainId };

async function fixture(db:DatabaseSync) {
  const eoa=privateKeyToAccount(generatePrivateKey()), pk=await softwarePasskey(iss);
  const rows = new Map<string,object>(), flags = new Set<string>();
  const now=()=>Math.floor(Date.now()/1000);
  const state={ fail:false, deployed:false, accredited:true };
  const reader:PrivateAgentPorts['reader']={
    state:async()=>state.deployed?'deployed':'undeployed',
    async describe({address,controller:c}) {
      const key=c.kind==='key'?c.signer:null, pk=c.kind==='passkey'?c:null;
      const init={mode:0,custodians:key?[key]:[],trustees:[],initialPasskeyX: BigInt(pk?.x??0),
        initialPasskeyY: BigInt(pk?.y??0),initialPasskeyRpIdHash:pk?.rpIdHash??zeroHash,
        initialPasskeyCredentialIdDigest:pk?.credentialIdDigest??zeroHash};
      const factoryCalldata=encodeFunctionData({abi:agentAccountFactoryAbi,functionName:'createAgentAccount',
        args:[init,[0,0,0,0,0,0,0],0n]});
      return {address,chainId,factory:settings.factory, factoryCalldata, initializationDigest:keccak256(factoryCalldata)};
    },
    verify:async()=>!state.fail&&!state.deployed,
  };
  const gate=createPrivateAgentGate({...settings,reader,sql:testMembershipSql(()=>db),now,
    custodian:async()=>({cSub:eoa.address,sign:d=>eoa.signMessage({message:{raw:d}})}),
    vault:{ async put(owner,id,data){rows.set(owner+id,structuredClone(data));return true},
      async read(owner,id){return structuredClone(rows.get(owner+id))} },
    resource:{displayName:async()=>null}});
  async function login(method:'passkey'|'email'|'google'|'siwe-eoa') {
    const nonce=rand().slice(2);
    const message=buildMessage({domain:new URL(iss).host,uri:iss,address:eoa.address,chainId,nonce,
      statement:HOME_SIWE_STATEMENT,issuedAt:new Date().toISOString()});
    const proof:PrivateAgentProof=method==='passkey'?await pk.freshProof():method==='siwe-eoa'?
      {kind:method,nonce,eoa:eoa.address.toLowerCase() as Hex,message,signature:await eoa.signMessage({message})}
      :method==='email'?{kind:method,nonce:rand(),rotation:0,hash:'ab'.repeat(32)}
      :{kind:method,nonce:rand(),rotation:0,sub:'synthetic-subject',iss:'https://accounts.google.com'};
    const s=await gate.open({iss,aud:settings.audience,chainId,agent,proof});
    if (!s) throw Error('fixture_login');
    return {iss,chainId,agent,session:s.session};
  }
  const key=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const facet={subjectAgent:reservedTerms.issuer,keyId:'issue',suite:'es256-vc-jose',
    publicKeyJwk:{...await crypto.subtle.exportKey('jwk',key.publicKey)},credentialTypes:['OpenBadgeCredential','BitstringStatusListCredential']};
  const signing:IssueVcJwtOptions={facet,signer:{alg:'ES256',sign:async bytes=>new Uint8Array(await crypto.subtle.sign(
    {name:'ECDSA',hash:'SHA-256'},key.privateKey,bytes as BufferSource))}};
  const lists={revocationList:iss+'/status/issue/revocation/0',suspensionList:iss+'/status/issue/suspension/0'};
  const row=estateCredentialType('reserved');
  const check=createEstateCredentialVerifier(row,{now:()=>Date.now(),resolveFacet:async()=>({ok:true,facet}),
    accredited:async()=>state.accredited,fetchStatusList:async url=>{
      const purpose=url===lists.revocationList?'revocation':'suspension';
      const bits=createStatusBitstring();
      if(flags.has(purpose))setStatusBit(bits,123,true);
      return issueVcJwt(buildStatusListCredential({issuerDid,listId:url,purpose,encodedList:await encodeStatusList(bits),
        validFrom:new Date(Date.now()-1000).toISOString(),validUntil:new Date(Date.now()+300000).toISOString()}),signing);
    }});
  const issue=vi.fn(async (q:{receipt?:string;operation:Hex})=>{
    const auth=decodeReserved(q.receipt!);
    if(!await verifiedReservedControl(reader,auth)||q.operation!==reservedOperation(auth.proof))return null;
    const badge=row.build({...expected,estateName:'AP1',id:crypto.randomUUID(),from:auth.proof.created,
      credentialStatus:bitstringStatusEntries({...lists,index:123})});
    return {credential:await issueVcJwt(badge,signing)};
  });
  const run=(session:Awaited<ReturnType<typeof login>>,cmd:MemberCommand)=>runEstateMember({
    gate,issuer:{issue},verify:jwt=>check(jwt,expected)},session,cmd);
  return {gate,login,run,pk,eoa,flags,state,issue};
}

it.each(['siwe-eoa','google','email','passkey'] as const)('issues privately and rechecks the same Estate Member via %s',async(method)=>{
  const db=new DatabaseSync(':memory:'); onTestFinished(()=>db.close());
  const f=await fixture(db);
  const session=await f.login(method);
  const read={op:'member.check'} as const;
  let answer=await f.run(session,read);
  if(method==='siwe-eoa'||method==='passkey'){
    expect(answer).toMatchObject({state:'approval'});
    const request=await f.run(session,{op:'member.prepare'});
    if (request?.op!=='member.prepare')throw Error('missing_request');
    const signature=method==='passkey'?await f.pk.sign(request.digest):await f.eoa.signMessage({message:{raw:request.digest}});
    const cmd={op:'member.issue',signature,nonce:request.proof.nonce} as const;
    expect(await f.run(session,{...cmd,nonce:rand()})).toBeNull();
    expect(await f.run(session,{...cmd,signature:rand()})).toBeNull();
    answer=await f.run(session,cmd);
    expect(await f.run(session,cmd)).toBeNull();
  }
  expect(answer).toMatchObject({state:'ready'});
  if (!answer||!('credential' in answer))throw Error('credential_missing');
  expect(await f.run(await f.login(method),read)).toMatchObject({credential:answer.credential,state:'ready'});
  f.flags.add('suspension');
  expect(await f.run(session,read)).toEqual({...read,state:'suspended'});
  f.flags.clear();f.flags.add('revocation');
  expect(await f.run(session,read)).toEqual({...read,state:'revoked'});
  f.flags.clear();f.state.accredited=false;
  expect(await f.run(session,read)).toEqual({...read,state:'unavailable'});
  expect(f.issue).toHaveBeenCalledTimes(1);
  f.state.deployed=true;
  expect(await f.run(session,read)).toBeNull();
});

it('resumes an interrupted device request with the original signed operation and expires a stale challenge', async()=>{
  const db=new DatabaseSync(':memory:'); onTestFinished(()=>db.close());
  const f=await fixture(db);
  const session=await f.login('siwe-eoa');
  const prepare=async()=>{
    const prepared=await f.run(session,{op:'member.prepare'});
    if(prepared?.op!=='member.prepare') throw Error('missing_request');
    return {op:'member.issue',nonce:prepared.proof.nonce,
      signature:await f.eoa.signMessage({message:{raw:prepared.digest}})} as const;
  };
  const expired=await prepare();
  vi.useFakeTimers({toFake:['Date']}); onTestFinished(()=>{ vi.useRealTimers(); });
  vi.setSystemTime(Date.now()+301000);
  expect(await f.run(session,expired)).toBeNull();
  expect(f.issue).not.toHaveBeenCalled();
  const cmd=await prepare();
  f.issue.mockResolvedValueOnce(null);
  expect(await f.run(session,cmd)).toEqual({op:cmd.op,state:'unavailable'});
  expect(await f.run(session,cmd)).toBeNull();
  expect(await f.run(session,{op:'member.check'})).toMatchObject({state:'ready'});
  expect(f.issue).toHaveBeenCalledTimes(2);
  expect(f.issue.mock.calls[0]).toEqual(f.issue.mock.calls[1]);
});
