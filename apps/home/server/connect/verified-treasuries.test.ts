import { beforeEach, expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintIdToken } from '@agenticprimitives/connect';

const state = vi.hoisted(() => ({types:new Map<string,string>(),down:false}));
vi.mock('@agenticprimitives/agent-naming',async importOriginal=>({
  ...await importOriginal<typeof import('@agenticprimitives/agent-naming')>(),
  AgentNamingClient: class {
    async readDerivedType(a:string) {
      if (state.down) throw Error('unreachable');
      return {agentType:state.types.get(a) ?? null};
    }
  },
}));
vi.mock('../_lib/verify-stewardship',()=>({
  verifyStewardship: async (_env:unknown,org:string,parent:string,wire?:{delegate:string;delegator:string;signature:string}) =>
    !!wire && wire.delegate===parent && wire.delegator===org && wire.signature==='valid',
  verifyOrgGrantToMember:async()=>false,
}));

const me='0x'+'1'.repeat(40),org='0x'+'2'.repeat(40),mine='0x'+'3'.repeat(40),theirs='0x'+'4'.repeat(40),other='0x'+'5'.repeat(40);
const base='https://home.test/connect/related-orgs?view=verified-treasuries';
const store = new Map<string,string>();
const link = (a:string,parent:string,kind:string,more:Record<string,unknown>={}) => {
  store.set('related:'+me+':'+a,JSON.stringify({
    kind,orgAgent:a,parent,relationship:'steward',stewardshipDelegation:{delegate:parent,delegator:a,signature:'valid'},...more,
  }));
};
async function setup() {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN','faithnet.me');
  const {onRequestGet} = await import('./related-orgs');
  const {getServer,resolveOrigin} = await import('../_lib/server-broker');
  const keys = await generateBrokerKeypair('ES256');
  const env = {AUTH_CODES:{get:async(k:string)=>store.get(k) ?? null},
    BROKER_PRIVATE_JWK:JSON.stringify(await crypto.subtle.exportKey('jwk',keys.privateKey)),
    BROKER_KID:'test',DEMO_SSO_AUD:'demo-sso',RPC_URL:'http://localhost:0'} as never;
  const {signer} = await getServer(env);
  const claims = {iss:resolveOrigin(new Request(base),env),sub:('eip155:34348:'+me) as never,ttlSeconds:3600};
  const token = await mintIdToken({...claims,aud:'saltexchange'},signer);
  const wrong = await mintIdToken({...claims,aud:'seed-bible-reader'},signer);
  const read = (extra='',bearer=token)=>onRequestGet({request:new Request(base+extra,
    {headers:{authorization:'Bearer '+bearer}}),env} as never);
  return {read,wrong,token};
}
beforeEach(()=>{
  store.clear();
  store.set('related-idx:'+me,JSON.stringify([org,mine,theirs,other]));
  link(org,me,'org'); link(mine,me,'person-treasury'); link(theirs,org,'org-treasury');
  state.down=false;state.types.clear();state.types.set(org,'org');state.types.set(me,'person');state.types.set(theirs,'treasury');
});

it('uses the signed subject, restricts the audience, and exposes only live verifications',async()=>{
  const {read,wrong,token}=await setup();
  const response=await read();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({ok:true,person:me,chainId:34348,treasuries:[
    {treasury:mine,parent:me,kind:'person-treasury'},{treasury:theirs,parent:org,kind:'org-treasury'},
  ]});
  expect((await read('',wrong)).status).toBe(403);
  expect((await read('',token+'bad')).status).toBe(401);
  expect((await read('&for='+other)).status).toBe(403);
  expect((await read('&client_id=saltexchange')).status).toBe(403);
});
it('fails closed for missing, expired or unrelated grants, members, ambiguous accounts and type conflicts',async()=>{
  const {read}=await setup();
  const rows=async()=>((await (await read()).json()) as {treasuries:unknown[]}).treasuries;
  link(org,me,'org',{status:'inactive'}); link(mine,me,'person-treasury',{stewardshipDelegation:null});
  expect(await rows()).toEqual([]);
  link(org,me,'org',{relationship:'member'}); link(mine,other,'person-treasury');
  expect(await rows()).toEqual([]);
  link(org,me,'org',{stewardshipDelegation:{delegate:me,delegator:org,signature:'expired'}});
  link(mine,me,'person-treasury',{stewardshipDelegation:{delegate:other,delegator:mine,signature:'valid'}});
  expect(await rows()).toEqual([]);
  link(org,me,'org'); link(mine,me,'person-treasury'); link(other,me,'person-treasury');
  store.set('member-mark:'+me+':'+org,'1');
  expect(await rows()).toEqual([]);
  store.delete('member-mark:'+me+':'+org); store.delete('related:'+me+':'+other);
  state.types.set(mine,'person'); state.types.set(theirs,'org');
  expect(await rows()).toEqual([]);
  state.down=true;
  expect((await read()).status).toBe(503);
});
