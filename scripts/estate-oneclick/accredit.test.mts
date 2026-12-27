import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { jcsCanonicalize } from '@agenticprimitives/verifiable-credentials';
import { accreditation } from './accredit.mts';
import { TOWN_REPORTED, stepsFor } from './plan.mts';

const {privateKey,publicKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const key = publicKey.export({format:'jwk'});
const hash = (c: string) => '0x'+c.repeat(64);
const ctx = {part:'all',town:'test-town',chainId:44,epoch:'ep_0123456789abcdef',registry:'0x'+'a'.repeat(40),
  estate:'test-estate',agent:'0x'+'b'.repeat(40),requestId:'req_aaaaaa'};
const pin = {key,chainId:44,epoch:ctx.epoch,registry:ctx.registry,policy:hash('f'),endpoint:'https://accredit.example/v1/estate-accreditation'};
const pins = JSON.stringify({[ctx.town]:pin});
const now = () => 800;
function reply(overrides: Record<string,unknown> = {}) {
  return async (url: unknown, init?: RequestInit) => {
    assert.equal(String(url),pin.endpoint);
    assert.equal(init?.method,'POST');
    assert.equal(init?.redirect,'error');
    const {type,nonce,epoch,target} = JSON.parse(String(init?.body));
    assert.equal(type,'ap.estate-accreditation.read.v1');
    assert.equal(epoch,ctx.epoch);
    assert.equal(target.policy,pin.policy);
    assert.equal(target.agent,ctx.agent);
    const body = {type:'ap.estate-accreditation.receipt.v1',nonce,operation:target.operation,observed:now(),
      freshUntil:now()+60,state:'active',uid:hash('a'),evidence:hash('b'),...overrides};
    const signature = sign('sha256',Buffer.from(jcsCanonicalize(JSON.parse(JSON.stringify(body)))),
      {key:privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
    return Response.json({body,signature});
  };
}
test('the town reads fresh evidence only after registering, on either hosting path',async()=>{
  for (const part of ['all','finish'] as const) {
    assert.equal(stepsFor(part).indexOf('accredit'),stepsFor(part).indexOf('town')+1);
    assert.equal((await accreditation({...ctx,part},{pins,send:reply(),now})).state,'done');
  }
  assert.ok(TOWN_REPORTED.has('accredit'));
  for (const part of ['estate','town'] as const) {
    assert.ok(!stepsFor(part).includes('accredit'));
    await assert.rejects(accreditation({...ctx,part},{pins,send:reply(),now}));
  }
});
test('a preview, an unconfigured town or an unfinalized grant never reports done',async()=>{
  const send = async (): Promise<Response> => { throw Error('unexpected outbound request'); };
  assert.equal((await accreditation(ctx,{pins,send,dry:true})).state,'waiting');
  assert.equal((await accreditation(ctx,{send})).state,'waiting');
  assert.equal((await accreditation(ctx,{pins,now,send:reply({state:'pending',uid:undefined,evidence:undefined})})).state,'waiting');
});
test('reject stale, foreign, widened, private, unsigned, redirected or replayed replies',async()=>{
  for (const change of [{observed:799},{observed:801},{freshUntil:800},{freshUntil:1101},{state:'denied'},
    {nonce:'foreign'},{operation:hash('f')},{uid:hash('0')},{evidence:''},{issuer:'extra'}]) {
    await assert.rejects(accreditation(ctx,{pins,now,send:reply(change)}));
  }
  for (const change of [{epoch:'ep_ffffffffffffffff'},{agent:'x'},{registry:ctx.agent},{chainId:45}])
    await assert.rejects(accreditation({...ctx,...change},{pins,now,send:reply()}));
  for (const change of [{key:{...key,d:'secret'}},{endpoint:'http://town.example/v1/estate-accreditation'},{policy:'*'}])
    await assert.rejects(accreditation(ctx,{pins:JSON.stringify({[ctx.town]:{...pin,...change}}),now,send:reply()}));
  let old = '';
  await accreditation(ctx,{pins,now,send:async (url,init) => {
    const r = await reply()(url,init); old = await r.clone().text(); return r;
  }});
  for (const response of [Response.json(JSON.parse(old)), Response.json({}), Response.redirect(pin.endpoint), Response.json('x'.repeat(5000))])
    await assert.rejects(accreditation(ctx,{pins,now,send:async () => response}));
});

test('an estate declares service only on an unset type and leaves existing profiles intact',async()=>{
  const {estateTypeCalls} = await import('./estate-agent-type.mts');
  const {AGENT_TYPE_ID,agentProfileResolverTypeAbi,PREDICATE_ID} = await import('@agenticprimitives/agent-naming');
  const {zeroHash,decodeFunctionData,getAddress} = await import('viem');
  const resolver = ctx.registry as `0x${string}`, agent = ctx.agent as `0x${string}`;
  const calls = estateTypeCalls(resolver,agent,zeroHash);
  assert.deepEqual(decodeFunctionData({abi:agentProfileResolverTypeAbi,data:calls[0]!.data}).args,
    [getAddress(agent),PREDICATE_ID.agentType,AGENT_TYPE_ID.service]);
  for (const id of [AGENT_TYPE_ID.service, AGENT_TYPE_ID.org]) assert.deepEqual(estateTypeCalls(resolver,agent,id),[]);
  assert.throws(()=>estateTypeCalls(resolver,agent,AGENT_TYPE_ID.person));
});
