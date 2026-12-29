import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash,generateKeyPairSync,randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import { estateIssuerFacet,ESTATE_ISSUER_SUITES } from '../../apps/shared/src/estate-issuer.ts';
import { publicationPlan,checkPublication,checkCommitment,type Installation } from '../lib/estate-publication.mts';
import { publicationListener } from '../lib/estate-publication-host.mts';
import { publicationConfig,installPublisher } from '../lib/install-issuer-publication.mts';
import { runtimePins,stageBinding,stageCheckout,checkPrivateService } from './issuer-publication.mts';
import { wranglerVars } from '../estate-shape.mts';

const hash=(c:string)=>('0x'+c.repeat(64)) as `0x${string}`;
const point=()=>generateKeyPairSync('ec',{namedCurve:'P-256'}).publicKey.export({format:'jwk'}) as Installation['revision']['publicKeyJwk'];
const id='green-estate',homeHost='members.example.org',agent='0x'+'1'.repeat(40);
const issuer='eip155:41:'+agent;
function fixture() {
  const facets=ESTATE_ISSUER_SUITES.map((suite,i)=>({suite,akcsKeyId:randomUUID(),attestation:hash(String(i+3)),
    document:{signature:'0x00',facetHash:'sha256:'+String(i+3).repeat(64),
      facet:estateIssuerFacet({ homeOrigin: 'https://home.example', agent,estate:id,suite,publicKeyJwk:point(),validFrom:'2026-01-01T00:00:00Z'})}}));
  const declared={type:'ap.estate-issuer.v1' as const,agent,chainId:41,attestationRegistry:'0x'+'a'.repeat(40),
    facets,statusMode:'bootstrap' as const};
  const estate={id,homeHost,zone:homeHost,town:'town-a',agents:{interactions:agent},issuer:declared};
  const input:Installation={type:'ap.estate-publication.v1',estate:id,head:{
    type:'CredentialStatusHeadV1',sequence:1,count:0,issuer,
    inventoryDigest:digest({type:'CredentialStatusInventoryV1',issuer,sequence:1,entries:[]})},
    resolver:'0x'+'2'.repeat(40) as Installation['resolver'],predicate:hash('b'),vpcServiceId:randomUUID(),
    revision:{keyId:'issuer-publication:'+id+'-connect-1',akcsKeyId:randomUUID(),publicKeyJwk:point()}};
  const vars={ESTATE_ID:id,BROKER_ISS:'https://'+homeHost,INTERACTIONS_SERVICE_SA:agent,
    CHAIN_ID:'41',PROFILE_RESOLVER:input.resolver,ISSUER:JSON.stringify(declared)};
  const toml='[env.'+id+']\nname = "green-runtime"\n[env.'+id+'.vars]\n'+
    Object.entries(vars).map(([k,v])=>k+" = '"+v+"'").join('\n')+
    '\n[env.blue.vars]\nISSUER = "untouched"\n[[env.blue.services]]\nbinding="ISSUER_PUBLICATION"\nservice="blue-private"\n';
  return {estate,input,vars,toml,plan:publicationPlan(estate,vars,input)};
}

test('the unsigned call and immutable service plan bind exactly one estate, inventory, VPC and key',()=>{
  const {plan,input,estate,vars}=fixture();
  assert.equal(plan.call.from,agent);
  assert.equal(plan.call.to,input.resolver);
  assert.equal(plan.call.value,'0');
  assert.ok(plan.call.data.endsWith(input.predicate.slice(2)+plan.call.commitment.slice(2)));
  assert.equal(Object.keys(plan.routes).length,3);
  const conf=publicationConfig(plan);
  assert.deepEqual([conf.workers_dev,conf.preview_urls,conf.routes],[false,false,[]]);
  assert.equal(conf.vpc_services[0]!.service_id,input.vpcServiceId);
  assert.deepEqual(Object.keys(conf.vars),['INSTALLATION']);
  const change=publicationPlan(estate,vars,{...input,head:{...input.head,sequence:2,count:1,inventoryDigest:hash('a')}});
  assert.equal(change.installation,plan.installation);
  assert.notEqual(change.approval,plan.approval);
  assert.throws(()=>publicationPlan(estate,vars,{...input,estate:'sibling'}));
  assert.throws(()=>publicationPlan(estate,vars,{...input,head:{...input.head,inventoryDigest:hash('b')}}));
  assert.throws(()=>publicationPlan(estate,{...vars,AKCS_ISSUER_TOKEN:'unapproved'},input));
  assert.throws(()=>publicationPlan(estate,vars,{...input,revision:{...input.revision,akcsKeyId:estate.issuer.facets[0]!.akcsKeyId}}));
  assert.throws(()=>publicationPlan(estate,vars,{...input,revision:{...input.revision,publicKeyJwk:{...input.revision.publicKeyJwk,d:'refused'} as never}}));
  assert.throws(()=>publicationPlan(estate,{...vars,INTERACTIONS_SERVICE_SA:'0x'+'a'.repeat(40)},input));
});

test('readback rejects unfinalized, wrong-chain, changed and stale commitments',async()=>{
  const {plan}=fixture();
  const block={number:4n,hash:hash('a'),timestamp:100n};
  const client={getChainId:async()=>41,getBlock:async()=>block,readContract:async()=>plan.call.commitment};
  const now=()=>100_000;
  assert.equal((await checkCommitment(plan,client,now)).block,4n);
  await assert.rejects(checkCommitment(plan,{...client,getChainId:async()=>42},now));
  await assert.rejects(checkCommitment(plan,{...client,readContract:async()=>hash('e')},now));
  await assert.rejects(checkCommitment(plan,client,()=>400_000));
  await assert.rejects(checkCommitment(plan,{...client,getBlock:async b=>'blockNumber' in b?{...block,hash:hash('f')}:block},now));
});

test('the revision verifier gets only the pinned issuer, key, sequence and three independently selected URLs',async()=>{
  const {plan}=fixture();
  const lists=Object.fromEntries(Object.values(plan.routes).map(url=>[url,'signed']));
  const snapshot={lists,revision:'signed-set',validFrom:100000,validUntil:200000};
  const now=()=>101000;
  await checkPublication(plan,snapshot,async(token,input)=>{
    assert.equal(token,'signed-set');
    assert.equal(input.keyId,plan.pins.revision.keyId);
    assert.equal(input.publicKeyJwk,plan.pins.revision.publicKeyJwk);
    assert.equal(input.url,plan.pins.origin+'/status/revision');
    assert.equal(input.issuer,issuer);
    assert.equal(input.sequence,1);
    assert.equal(input.lists.token.url,plan.routes.token);
    assert.equal(input.nowSeconds,101);
    return true;
  },now);
  await assert.rejects(checkPublication(plan,snapshot,async()=>false,now));
  await assert.rejects(checkPublication(plan,snapshot,async()=>true,()=>200000));
  await assert.rejects(checkPublication(plan,{...snapshot,lists:{...lists,other:'forged'}},async()=>true,now));
});

test('private installation dry-builds the real Worker deterministically and refuses changed approvals before provider access',async()=>{
  const {plan}=fixture();
  const dry=await installPublisher(plan);
  assert.equal(dry.state,'preview');
  assert.match(dry.moduleHash,/^[0-9a-f]{64}$/);
  assert.deepEqual(await installPublisher(plan),dry);
  await assert.rejects(installPublisher(plan,{approve:hash('0'),callerFile:'unopened',
    get:async()=>assert.fail('no provider read'),verify:async()=>assert.fail('no install')}),/approval_changed/);
});

test('provider readback requires a private, single active publisher, exact bindings and no bootstrap caller',async()=>{
  const {plan}=fixture();
  const version=randomUUID();
  const bindings=[{name:'INSTALLATION',type:'plain_text',text:plan.installation},
    {name:'PUBLICATION_VPC',type:'vpc_service',service_id:plan.pins.vpcServiceId},
    {name:'PUBLICATION_CALLER',type:'secret_text'}];
  const runtime=[{name:'CHAIN_ID',type:'plain_text',text:'41'},
    {name:'PROFILE_RESOLVER',type:'plain_text',text:plan.pins.profile.resolver},
    {name:'ISSUER',type:'plain_text',text:JSON.stringify(plan.pins.issuer)},
    {name:'ISSUER_PUBLICATION_PINS',type:'plain_text',text:JSON.stringify(runtimePins(plan))},
    {name:'ESTATE_ID',text:id},{name:'BROKER_ISS',text:plan.pins.origin}];
  const sub={enabled:false,previews_enabled:false};
  const get=async(path:string)=>path==='scripts/'+plan.pins.service?'verified-code':path.startsWith('domains?')?[]:path.endsWith('/subdomain')?sub:
    path.endsWith('/deployments')?{deployments:[{versions:[{version_id:version,percentage:100}]}]}:
    {bindings:path.startsWith('scripts/green-runtime/')?runtime:bindings};
  const verify=(active=false)=>checkPrivateService(plan,'green-runtime',version,active,get,'verified-code');
  await verify();
  await assert.rejects(checkPrivateService(plan,'green-runtime',version,false,get,'wrong-code'));
  await assert.rejects(verify(true));
  runtime.push({name:'ISSUER_PUBLICATION',type:'service',service:plan.pins.service} as never);
  await verify(true);
  sub.previews_enabled=true;
  await assert.rejects(verify());
  sub.previews_enabled=false;
  runtime.push({name:'AKCS_ISSUER_TOKEN',text:''});
  await assert.rejects(verify());
  runtime.pop();
  bindings[1]!.service_id=randomUUID();
  await assert.rejects(verify());
  await assert.rejects(checkPrivateService(plan,'green-runtime',randomUUID(),false,get,'verified-code'));
});

test('CLI preview is offline, staging is approval-bound, rerunnable and preserves other environments',()=>{
  const {plan,toml,input,estate}=fixture();
  const root=mkdtempSync(join(tmpdir(),'estate-publication-'));
  try {
    const config=join(root,'apps/agent-runtime/wrangler.toml');
    mkdirSync(join(root,'apps/agent-runtime'),{recursive:true});
    mkdirSync(join(root,'estates'));
    writeFileSync(config,toml);
    writeFileSync(join(root,'estates',id+'.estate.json'),JSON.stringify(estate));
    writeFileSync(join(root,'manifest.json'),JSON.stringify(input));
    const cli=fileURLToPath(new URL('./issuer-publication.mts',import.meta.url));
    const run=spawnSync(process.execPath,[fileURLToPath(import.meta.resolve('tsx/cli')),cli,'--estate',id,'--manifest','manifest.json'],
      {cwd:root,env:{PATH:process.env.PATH},encoding:'utf8'});
    assert.equal(run.status,0,run.stderr);
    assert.equal(JSON.parse(run.stdout).approval,plan.approval);
    assert.equal(readFileSync(config,'utf8'),toml);
    assert.throws(()=>stageCheckout(root,plan,toml,hash('0')));
    assert.throws(()=>stageBinding(toml+'[[env.'+id+'.services]]\nbinding="ISSUER_PUBLICATION"\nservice="other"\n',plan));
    assert.equal(stageCheckout(root,plan,toml,plan.approval),'staged');
    const staged=readFileSync(config,'utf8');
    assert.equal(JSON.parse(wranglerVars(config,id).ISSUER!).statusMode,'vault');
    assert.equal(wranglerVars(config,'blue').ISSUER,'untouched');
    assert.equal(stageCheckout(root,plan,staged,plan.approval),'unchanged');
    assert.equal((staged.match(/service = "green-estate-issuer-publication"/g)||[]).length,1);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('the private host can only read the approved deployment, publish its own set or verify a public revision',async()=>{
  const {plan}=fixture();
  const caller='a'.repeat(43);
  let published=0;
  const host=publicationListener(plan.installation,{
    async current(){return null;},
    async publish(){published++;return {lists:{},revision:'signed',validFrom:10,validUntil:20};},
    async verifyRevision(){return true;},
  },createHash('sha256').update(caller).digest('hex'));
  host.listen(0,'127.0.0.1');
  try {
    await once(host,'listening');
    const address=host.address();
    assert.ok(address && typeof address==='object');
    const send=(body:object,auth=caller)=>fetch('http://127.0.0.1:'+address.port+'/v1/estate-publication',{
      method:'POST',headers:{'content-type':'application/json','x-ap-authorization':'Bearer '+auth},
      body:JSON.stringify({installation:plan.installation,...body}),
    });
    assert.equal((await send({op:'publish'},'b'.repeat(43))).status,403);
    assert.equal((await send({op:'publish',installation:hash('f')})).status,403);
    for (const body of [{op:'restore'},{op:'sign'},{op:'publish',head:plan.head},{op:'publish',message:'x'}])
      assert.equal((await send(body)).status,403);
    assert.equal(published,0);
    assert.equal((await send({op:'publish'})).status,200);
    assert.equal(published,1);
    assert.equal(await (await send({op:'verifyRevision',token:'public',input:{}})).json(),true);
  } finally {host.close();}
});
