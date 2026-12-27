// The naming holder's installation checks (ap-federation spec 464).
import {expect,it,vi} from 'vitest';
import {createNameHolderWorker,type NameHolderEnv} from '../src/name-holder-worker.js';
// The station's broker transport is not part of an estate branch; its test stays with the station code.

const addr=(n:string)=>'0x'+n.repeat(40);
const site={origin:'https://home.example.invalid',estate:'test-home',chainId:11,audience:addr('2'),emailIssuer:addr('9'),nameIssuer:addr('3')};
function env(patch:Partial<NameHolderEnv>={}):NameHolderEnv {
  return {HOLDER_SITE:JSON.stringify(site),
    HOLDER_SESSION:{verifySession:vi.fn(async()=>null)},HOLDER_CUSTODY:{hasCustody:vi.fn(async()=>false)},
    HOLDER_POLICY:{authorize:vi.fn(async()=>null)},HOLDER_ENROLMENT:{read:vi.fn()},
    HOLDER_SIGNER:{sign:vi.fn()},HOLDER_EVIDENCE:{verify:vi.fn()},...patch};
}
const post=(worker:{fetch(r:Request):Promise<Response>},path:string,body:object)=>worker.fetch(new Request('https://holder.internal/'+path,
  {method:'POST',redirect:'manual',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));

it('installs only with a complete, distinct set of pins and ports',()=>{
  expect(()=>createNameHolderWorker(env())).not.toThrow();
  const shared={verifySession:vi.fn(),hasCustody:vi.fn()};
  for(const bad of [
    env({HOLDER_SITE:JSON.stringify({...site,nameIssuer:site.emailIssuer})}),
    env({HOLDER_SITE:JSON.stringify({...site,nameIssuer:site.audience})}),
    env({HOLDER_SITE:JSON.stringify({...site,extra:1})}),
    env({HOLDER_SITE:JSON.stringify({origin:site.origin,estate:site.estate,chainId:11,audience:site.audience,nameIssuer:site.nameIssuer})}),
    env({HOLDER_ENROLMENT:undefined as unknown as NameHolderEnv['HOLDER_ENROLMENT']}),
    env({HOLDER_SESSION:shared,HOLDER_CUSTODY:shared}),
  ]) expect(()=>createNameHolderWorker(bad)).toThrow();
});

it('refuses without a redeemed consent handle and never reaches policy, signer or a mailbox',async()=>{
  const e=env();
  const worker=createNameHolderWorker(e);
  const scope={subject:'eip155:11:'+addr('1'),estate:site.estate,origin:site.origin,audience:site.audience};
  for(const [path,body] of [
    ['proof',{session:'bearer-token',scope:{...scope,purpose:'name.register',operationId:'0x'+'4'.repeat(64),operation:'registered',reference:'0x'+'4'.repeat(64)}}],
    ['proof',{session:'bearer-token',scope:{...scope,purpose:'estate.member',operationId:'0x'+'4'.repeat(64),operation:'member',reference:'0x'+'4'.repeat(64)}}],
    ['open',{session:'home.'+addr('1')+'.'+crypto.randomUUID(),scope,email:'one@example.invalid'}],
    ['mailbox-status',{session:'home.'+addr('1')+'.'+crypto.randomUUID(),scope,connection:{}}],
  ] as const) expect((await post(worker,path,body)).status).toBe(403);
  expect(e.HOLDER_POLICY.authorize).not.toHaveBeenCalled();
  expect(e.HOLDER_SIGNER.sign).not.toHaveBeenCalled();
});
