// Existing real SIWE and passkey messages with a disposable Home and mock
// private gate. The runtime tests cover real enrollment and pinned reader checks.
import { expect, it, vi } from 'vitest';
import { buildMessage } from '@agenticprimitives/connect-auth/siwe';
import { encodeWebAuthnSignature } from '@agenticprimitives/agent-account';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { sha256, toHex } from 'viem';
import type { PrivateAgentLogin } from '@ap-home/shared/private-agent';
import type { Env } from '../_lib/server-broker';
import { PRIVATE_SIWE_STATEMENT, SETUP_SIWE_STATEMENT } from '../../src/lib/private-sign-in';
import { onRequestGet as challenge } from './passkey-challenge';
import { onRequestGet as nonce } from './nonce';
import { onRequestPost as passkey } from './passkey';
import { onRequestPost as siwe } from './siwe';

const agent = ('0x' + 'a'.repeat(40)) as `0x${string}`;
const id = ('0x' + 'b'.repeat(64)) as `0x${string}`;
const host = 'home.example.test', iss = 'https://' + host, aud = 'demo-sso';
const derive = vi.fn(async () => agent);
const deployed = vi.fn(async () => { throw Error('deployed-only read'); });
vi.mock('@agenticprimitives/agent-account', async importOriginal => ({
  ...await importOriginal<typeof import('@agenticprimitives/agent-account')>(),
  AgentAccountClient: class { getAddressForAgentAccount = derive; isDeployed = deployed; },
}));

function fixture(explicit = false, setup?:'passkey'|'siwe-eoa') {
  const rows = new Map<string,string>();
  const gate = {
    open: vi.fn(async (q: PrivateAgentLogin): Promise<unknown> => ({
      session: '0x' + '12'.repeat(32), expires: Math.floor(Date.now()/1000)+60, agent, method:q.proof.kind,
    })),
    state: vi.fn(async () => setup ? 'reserved' as string : 'absent'),
    act: vi.fn(async (q:{command:{action:string}}) => q.command.action==='logout' ? {action:'logout'} :
      {action:'summary',agent,chainId:34348,expires:Math.floor(Date.now()/1000)+60,method:setup,grants:[]}),
  };
  const env = { DEMO_SSO_AUD: aud, ALLOWED_ISSUER_HOSTS:host, PRIVATE_AGENT_GATE:gate, AUTH_CODES:{
    get:async (k:string)=>rows.get(k) ?? null, put:async (k:string,v:string)=>rows.set(k,v),
    take:async (k:string)=>{ const value = rows.get(k); rows.delete(k); return value ?? null; },
    delete:async (k:string)=>rows.delete(k),
  } } as unknown as Env;
  const ctx = (path:string, body?: object, mode = explicit, origin = iss) => ({
    request:new Request(iss + '/connect/' + path,{ method:body ? 'POST' : 'GET',
      headers:{ origin, 'sec-fetch-site':'same-origin', 'content-type':'application/json',
        ...(setup && {'x-home-agent':agent, 'x-home-setup':'deploy-v1',cookie:'__Host-ap-private='+agent+'.0x'+'34'.repeat(32)}),
        ...(mode && {'x-home-private':'reserved-v1'}) }, ...(body && {body:JSON.stringify(body)}) }),
    env,
  });
  async function assertion() {
    const { challenge: q } = await (await challenge(ctx('passkey-challenge'))).json() as {challenge:string};
    const signature = encodeWebAuthnSignature({ credentialIdDigest:id, r:1n, s:2n,
      challengeIndex:0n,typeIndex:0n,authenticatorData:'0x01',clientDataJSON:'{}' });
    return {credentialIdDigest:id,pubKeyX:'123',pubKeyY:'456',challenge:q,signature,aud};
  }
  async function sign(over: object = {}) {
    const account = privateKeyToAccount(generatePrivateKey());
    const { nonce: value } = await (await nonce(ctx('nonce'))).json() as {nonce:string};
    const message = buildMessage({address:account.address,chainId:34348,domain:host,nonce:value,
      statement:setup ? SETUP_SIWE_STATEMENT : explicit ? PRIVATE_SIWE_STATEMENT : 'Sign in to Agentic Connect — proving you control this wallet.',
      uri:explicit ? iss + '/private-agent' : iss,...over});
    return {message,signature:await account.signMessage({message}),aud};
  }
  return {ctx,gate,env,rows,assertion,sign};
}

for (const explicit of [false,true]) {
  it('uses the matching RP and credential for ' + (explicit ? 'selected' : 'default') + ' private passkey sign-in',async()=>{
    const { ctx,gate,rows,assertion } = fixture(explicit);
    const body = await assertion();
    const r = await passkey(ctx('passkey',body));
    expect(await r.json()).toEqual({status:'reserved',agent});
    expect(derive).toHaveBeenCalledWith({mode:0,custodians:[],salt:0n,
      passkey:{credentialIdDigest:id,x:123n,y:456n,rpIdHash:sha256(toHex(host))}});
    expect(gate.open).toHaveBeenCalledExactlyOnceWith({iss,aud,agent,chainId:34348,proof:{kind:'passkey',
      credentialIdDigest:id,x:toHex(123n,{size:32}),y:toHex(456n,{size:32}),challenge:body.challenge,signature:body.signature}});
    expect((await passkey(ctx('passkey',body))).ok).toBe(false);
    expect(rows.size).toBe(0);
    expect(deployed).not.toHaveBeenCalled();
  });

  it('requires a fresh SIWE message with the exact audience and purpose in ' + (explicit ? 'private' : 'ordinary') + ' mode',async()=>{
    const {ctx,gate,rows,sign} = fixture(explicit);
    const body = await sign();
    expect((await siwe(ctx('siwe',body,!explicit))).ok).toBe(false);
    const reply = await siwe(ctx('siwe',body));
    expect(await reply.json()).toEqual({status:'reserved',agent});
    expect((await siwe(ctx('siwe',body))).ok).toBe(false);
    for (const invalid of [{uri:'https://other.example.test'}, {chainId:1}, {statement:'Connect to another service'}]) {
      expect((await siwe(ctx('siwe',await sign(invalid)))).ok).toBe(false);
    }
    expect((await siwe(ctx('siwe',{...await sign(),aud:'other'}))).ok).toBe(false);
    expect(gate.open).toHaveBeenCalledOnce();
    expect(gate.open.mock.calls[0]![0].proof).toMatchObject({kind:'siwe-eoa',nonce:expect.stringMatching(/^[0-9a-f]{32}$/)});
    expect([...rows.keys()].some(k => k.startsWith('facet:'))).toBe(false);
  });
}

it('rejects a different signing passkey, stale or malformed enrollment target and a denied private gate',async()=>{
  const {ctx,gate,rows,assertion} = fixture();
  expect((await passkey(ctx('passkey',{...await assertion(),credentialIdDigest:toHex(1n,{size:32})}))).ok).toBe(false);
  const key = 'facet:cred:passkey:'+id;
  for (const raw of ['malformed', JSON.stringify([{agent:'eip155:34348:0x'+'c'.repeat(40),ref:'kv-cred',assurance:'asserted'}])]) {
    rows.set(key,raw);
    expect((await passkey(ctx('passkey',await assertion()))).ok).toBe(false);
  }
  rows.delete(key);
  expect(gate.open).not.toHaveBeenCalled();
  gate.open.mockResolvedValueOnce(null);
  const r = await passkey(ctx('passkey',await assertion()));
  expect(r.status).toBe(403);
  expect(r.headers.get('set-cookie')).toBeNull();
  expect(deployed).not.toHaveBeenCalled();
});

it('denies unknown private selectors, cross-origin reads, missing bindings and state outages',async()=>{
  const {ctx,gate,env,sign} = fixture(true);
  const bad = ctx('nonce');
  bad.request.headers.set('x-home-private','bad');
  expect((await nonce(bad)).status).toBe(403);
  expect((await nonce(ctx('nonce',undefined,true,'https://other.example.test'))).status).toBe(403);
  const body = await sign();
  delete env.PRIVATE_AGENT_GATE;
  expect((await siwe(ctx('siwe',body))).status).toBe(403);
  expect(gate.open).not.toHaveBeenCalled();
  const normal = fixture();
  normal.gate.state.mockResolvedValue('unavailable');
  expect((await siwe(normal.ctx('siwe',await normal.sign()))).status).toBe(403);
  expect(normal.gate.open).not.toHaveBeenCalled();
});

for (const method of ['siwe-eoa','passkey'] as const) it('requires fresh '+method+' setup proof bound to the active agent',async()=>{
  const {ctx,gate,assertion,sign} = fixture(true,method);
  const route = method==='passkey' ? passkey : siwe;
  const prove = async()=>method==='passkey' ? ctx('passkey',await assertion()) : ctx('siwe',await sign());
  const ordinary = await prove();
  ordinary.request.headers.delete('x-home-setup');
  expect((await route(ordinary)).status).toBe(403);
  const stale = await prove();
  stale.request.headers.set('cookie','__Host-ap-private='+agent+'.0x'+'45'.repeat(32));
  expect((await route(stale)).status).toBe(403);
  if(method==='siwe-eoa') expect((await siwe(ctx('siwe',await sign({statement:PRIVATE_SIWE_STATEMENT})))).ok).toBe(false);
  expect(gate.open).not.toHaveBeenCalled();
  gate.open.mockResolvedValueOnce(null);
  expect((await route(await prove())).status).toBe(403);
  const approved=await prove();
  const answer=await route({...approved,request:approved.request.clone()});
  expect(await answer.json()).toEqual({status:'setup',agent,method});
  expect(answer.headers.get('set-cookie')).toBeNull();
  expect((await route(approved)).status).toBe(403);
});
