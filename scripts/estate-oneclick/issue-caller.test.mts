import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { jcsCanonicalize } from '@agenticprimitives/verifiable-credentials';
import { ISSUE_SECRET, issuePlan, issueCommands, issueRuntime, renewIssueCaller } from './issue-caller.mts';
import { runtimeOperator, sealedLease } from './issue-operator.mts';
import { commands, type CvmRun } from './kms.mts';
import { loadTown } from './town.mts';

const {kms}=loadTown('faithchain');
const hex=(x:string,n=64)=>'0x'+x.repeat(n);
const p={estate:'lake-estate',requestId:'req_abc123',tenantLabel:'estate-'+'b'.repeat(32),
  town:'lake-town',chainId:44,epoch:'ep_0123456789abcdef',registry:hex('a',40),
  agent:hex('b',40),issuer:hex('c',40),keyId:randomUUID(),accountId:'a'.repeat(32),
  kmsOrigin:'https://custody.invalid',runtimeEtag:hex('e')};
const plan=issuePlan(p);
const cmd=issueCommands(kms,p);
const grant=generateKeyPairSync('ec',{namedCurve:'P-256'});
const jwk=generateKeyPairSync('ec',{namedCurve:'P-256'}).publicKey.export({format:'jwk'});
const pin={key:grant.publicKey.export({format:'jwk'}),chainId:p.chainId,epoch:p.epoch,registry:p.registry,
  policy:hex('6'),endpoint:'https://town.invalid/v1/estate-accreditation'};
const issuer={type:'ap.estate-issuer.v1',agent:p.issuer,statusMode:'vault',chainId:p.chainId,
  attestationRegistry:p.registry,facets:[{suite:'es256-vc-jose',akcsKeyId:p.keyId,attestation:hex('3'),
    document:{facet:{subjectAgent:p.issuer,suite:'es256-vc-jose',keyId:plan.purpose,publicKeyJwk:jwk,
      credentialTypes:['OpenBadgeCredential','urn:ap:EstateMembership','urn:ap:EstateEmailVerified']}}}]};
const vars={ESTATE_ID:p.estate,CHAIN_ID:'44',A2A_KMS_BACKEND:'agentic-kms',AKCS_TENANT_ID:p.estate,
  AKCS_BASE_URL:p.kmsOrigin,INTERACTIONS_SERVICE_SA:p.issuer,ISSUER:JSON.stringify(issuer)};
const bindings=[
  ...Object.entries(vars).map(([name,text])=>({name,type:'plain_text',text})),
  ...['CREDENTIAL_EVIDENCE','AKCS_TOKEN','AKCS_ISSUER_TOKEN','AKCS_HOLDER_TOKEN'].map(name=>({name,type:'secret_text'})),
];
const active={callerId:randomUUID(),subject:plan.caller,issuer:kms.issuer,status:'ACTIVE',
  signingPurposes:[plan.signing],purposes:[plan.purpose],operations:['key-public-key','key-sign']};
const key={name:'lake-estate-issuer-vc-jose',purpose:plan.purpose,keyId:p.keyId,state:'ACTIVE',
  kind:'SIGNING',protectionLevel:'CVM_WRAPPED'};
const encode=(o:object)=>Buffer.from(JSON.stringify(o)).toString('base64url');

function fixture() {
  const db={tenantId:p.estate,name:p.tenantLabel,status:'ACTIVE',keys:[key],callers:[] as typeof active[]};
  const state={db,binds:0,leases:0,reads:0,approvals:0,writes:0,installed:false,expire:false,
    etag:p.runtimeEtag,pub:jwk,subject:plan.caller,ttl:3600,active,token:'',wrongReadback:false};
  const run:CvmRun=(command,options)=>{
    assert.equal(options?.secret,true);
    if(command===cmd.bind) {state.binds++;db.callers.push(state.active);return '';}
    assert.equal(command,cmd.status);
    // Execute the precise filtered status query against synthetic operator rows.
    const program=command.split("python3 -c '")[1]!.slice(0,-1);
    return execFileSync('python3',['-c',program],{input:JSON.stringify({tenants:[db]}),encoding:'utf8'});
  };
  const now=()=>1000;
  function lease(command:string){
    assert.equal(command,cmd.mint);
    state.leases++;
    state.token=encode({alg:'EdDSA',kid:kms.kid})+'.'+encode({sub:state.subject,iss:kms.issuer,aud:kms.audience,
      iat:now(),exp:now()+state.ttl,jti:randomUUID()})+'.synthetic';
    return state.token;
  }
  const send:typeof fetch=async (url,init)=>{
    if (String(url)===pin.endpoint){
      assert.equal(init?.redirect,'error');
      assert.equal(init?.headers && new Headers(init.headers).has('authorization'),false);
      const {nonce,target}=JSON.parse(String(init?.body));
      assert.equal(target.agent,p.agent);
      state.approvals++;
      const body={type:'ap.estate-accreditation.receipt.v1',operation:target.operation,nonce,
        observed:now(),freshUntil:now()+30,...(state.expire && state.approvals===2 ? {state:'pending'} :
          {state:'active',uid:hex('b'),evidence:hex('d')})};
      const signature=sign('sha256',Buffer.from(jcsCanonicalize(body)),{key:grant.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
      return Response.json({body,signature});
    }
    assert.equal(String(url),p.kmsOrigin+'/v1/keys/'+p.keyId+'/public-key');
    assert.equal(init?.method,'GET');
    assert.equal(init?.redirect,'manual');
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+state.token);
    assert.equal(new Headers(init.headers).get('x-akcs-tenant-id'),p.estate);
    state.reads++;
    return Response.json({protectionLevel:'CVM_WRAPPED',publicKeyJwk:{...state.pub,kid:p.keyId}});
  };
  const version=randomUUID();
  const cf:typeof fetch=async(url,init)=>{
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer operator-test');
    const path='https://api.cloudflare.com/client/v4/accounts/'+p.accountId+'/workers/scripts/lake-estate-runtime';
    const respond=(result:object)=>Response.json({success:true,result});
    const secret={name:ISSUE_SECRET,type:'secret_text'};
    if(String(url)===path+'/deployments')return respond({deployments:[{versions:[{version_id:version,percentage:100}]}]});
    if(String(url)===path+'/versions/'+version)return respond({resources:{script:{etag:state.etag.slice(2)},
      bindings:state.installed && !state.wrongReadback ? [...bindings,secret] : bindings}});
    assert.equal(String(url),path+'/secrets');
    assert.equal(init?.method,'PUT');
    assert.deepEqual(JSON.parse(String(init.body)),{...secret,text:state.token});
    state.writes++;
    state.installed=true;
    return respond(secret);
  };
  const renew=()=>renewIssueCaller(p,kms,{run,lease,send,now,pins:JSON.stringify({[p.town]:pin}),...runtimeOperator(p,'operator-test',cf)});
  return {state,renew};
}

test('one caller, one vc-jose key, one signing purpose and no shared grants',()=>{
  assert.equal(plan.caller,'lake-estate-issue');
  assert.equal(plan.purpose,'issuer-key:vc-jose:lake-estate-connect-1');
  assert.match(cmd.bind,/--operations key-public-key,key-sign --purposes issuer-key:vc-jose:lake-estate-connect-1 --audiences issuer-key:vc-jose:lake-estate-connect-1 --protection-levels CVM_WRAPPED --signing-purposes ES256_ISSUE_SHA256 --require-authority-evidence /);
  assert.doesNotMatch(cmd.bind,/\*|ES256_STATUS|sd-jwt|--profile|RAW_|key-create/);
  assert.match(cmd.mint,/--ttl-secs 3600 --subject lake-estate-issue /);
  assert.doesNotMatch(commands(kms,p.estate).bindIssuer,/ES256_ISSUE/);
  assert.doesNotMatch(commands(kms,p.estate).bindRuntime,/ES256_ISSUE/);
  assert.throws(()=>issuePlan({...p,estate:p.town}));
});

test('first install and renewal recheck the town and public key, replacing only the issuing token',async()=>{
  const {state,renew}=fixture();
  state.db.callers.push({...active,subject:p.estate+'-issuer',signingPurposes:['ES256_STATUS_SHA256']},
    {...active,subject:p.estate+'-runtime',purposes:['*'],signingPurposes:['ETHEREUM_PERSONAL_SIGN']});
  const a=await renew();
  const first=state.token;
  const b=await renew();
  assert.deepEqual(a,b);
  assert.notEqual(state.token,first);
  assert.ok(!JSON.stringify(a).includes(first));
  assert.deepEqual([state.binds,state.leases,state.reads,state.approvals,state.writes],[1,2,2,4,2]);
});

test('disable, ambiguous, expanded, old, foreign or different key grants cannot mint or write',async()=>{
  for (const c of [{status:'DISABLED'},{issuer:'https://other.invalid'},{purposes:['*']},
    {signingPurposes:undefined},{signingPurposes:['*']},{signingPurposes:[plan.signing,'ES256_STATUS_SHA256']},
    {operations:['key-public-key','key-sign','key-create']},{purposes:['issuer-key:sd-jwt:lake-estate-connect-1']}]) {
    const {state,renew}=fixture();
    state.db.callers=[{...active,...c} as typeof active];
    await assert.rejects(renew);
    assert.equal(state.binds+state.leases+state.writes,0);
  }
  for(const data of [{name:'lake-estate'},{callers:[active,active]},{keys:[key,key]},
    {keys:[{...key,state:'DISABLED'}]},{keys:[{...key,keyId:randomUUID()}]},
    {callers:[{...active,subject:p.estate+'-runtime',purposes:['*'],signingPurposes:['*']}]},
    {callers:[{...active,subject:p.estate+'-runtime',purposes:['*']}]}]) {
    const {state,renew}=fixture();
    Object.assign(state.db,data);
    await assert.rejects(renew);
    assert.equal(state.binds+state.leases+state.writes,0);
  }
  const {state,renew}=fixture();
  state.active={...active,signingPurposes:[]};
  await assert.rejects(renew);
  assert.equal(state.binds,1);
  assert.equal(state.leases,0);
});

test('stale accreditation, unrelated tokens, lease drift, wrong JWK or deployed code refuse release',async()=>{
  for (const patch of [{expire:true},{subject:p.estate+'-holder'},{subject:p.estate+'-runtime'},
    {subject:p.estate+'-issuer'},{ttl:31536000},{pub:pin.key},{etag:hex('d')}]) {
    const {state,renew}=fixture();
    Object.assign(state,patch);
    await assert.rejects(renew);
    assert.equal(state.writes,0);
  }
  const {state,renew}=fixture();
  state.wrongReadback=true;
  await assert.rejects(renew,/runtime/);
  assert.equal(state.writes,1);
});

test('require the deployed evidence secret, membership facet and vault-backed status',()=>{
  for(const changes of [{AKCS_TENANT_ID:'other'},{CHAIN_ID:'88'},{INTERACTIONS_SERVICE_SA:p.agent},
    {ISSUER:JSON.stringify({...issuer,statusMode:'bootstrap'})},{ISSUER:JSON.stringify(issuer).replace('EstateMembership','Other')},
    {CREDENTIAL_EVIDENCE:'inline'},{[ISSUE_SECRET]:'inline'}]) {
    assert.throws(()=>issueRuntime(p,p.runtimeEtag,bindings.map(b=>Object.hasOwn(changes,b.name)
      ? {name:b.name,type:'plain_text',text:changes[b.name as keyof typeof changes]}:b)
      .concat(Object.hasOwn(changes,ISSUE_SECRET)?[{name:ISSUE_SECRET,type:'plain_text'}]:[])));
  }
});

test('the run-command channel returns a sealed payload without plaintext',()=>{
  const sentinel='synthetic-operator-lease';
  const out=sealedLease((script,o)=>{
    assert.equal(o?.secret,true);
    const result=execFileSync('bash',['-eo','pipefail','-c',script],{encoding:'utf8'});
    assert.ok(!result.includes(sentinel));
    return result;
  },'printf "'+sentinel+'\\n"');
  assert.equal(out,sentinel);
});

test('offline preview needs a protected profile, and CI cannot apply one',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ap-issue-'));
  const profile=join(dir,'profile.json');
  const args=['--import','tsx','scripts/estate-oneclick/issue-operator.mts',profile];
  const env={PATH:process.env.PATH,CI:'true'};
  try {
    writeFileSync(profile,JSON.stringify({target:p,revision:'f'.repeat(40),akcsSha256:'1'.repeat(64),
      pins:{[p.town]:pin}}),{mode:0o600});
    const preview=execFileSync(process.execPath,args,{env,encoding:'utf8'});
    assert.deepEqual(JSON.parse(preview),{preview:true,...plan});
    const refused=spawnSync(process.execPath,[...args,'--run'],{env,encoding:'utf8'});
    assert.equal(refused.status,1);
    assert.match(refused.stderr,/protected town operator checkout/);
    assert.equal(refused.stdout,'');
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});
