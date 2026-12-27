import { expect, it, vi } from 'vitest';
import { generateBrokerKeypair, mintIdToken } from '@agenticprimitives/connect';

it('keeps Salt email actions and sent addresses scoped to their verified app', async () => {
  vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN','faithnet.me');
  const {onRequestGet, onRequestPost} = await import('./friend-invite');
  const {getServer, resolveOrigin} = await import('../_lib/server-broker');
  const keys = await generateBrokerKeypair('ES256');
  const data = new Map<string,string>();
  const env = {
    AUTH_CODES:{
      get:async(k:string)=>data.get(k) ?? null,
      put:async(k:string,v:string)=>data.set(k,v),
      delete:async(k:string)=>data.delete(k),
    },
    BROKER_PRIVATE_JWK:JSON.stringify(await crypto.subtle.exportKey('jwk', keys.privateKey)),
    BROKER_KID:'test-broker',
    DEMO_SSO_AUD:'demo-sso', RPC_URL:'http://localhost:0',
  } as never;
  const base = 'https://home.test/connect/friend-invite/email';
  const {signer} = await getServer(env);
  const person = '0x'+'1'.repeat(40);
  const token = await mintIdToken({iss:resolveOrigin(new Request(base),env), sub:('eip155:84532:'+person) as never, aud:'saltexchange', ttlSeconds:3600},signer);
  const headers = {authorization:'Bearer '+token,'content-type':'application/json'};
  const post = (body:unknown) => onRequestPost({request:new Request(base,{headers,method:'POST',body:JSON.stringify(body)}),env} as never);
  const list = async () => (await onRequestGet({request:new Request(base,{headers}),env} as never)).json();
  const elsewhere = 'b'.repeat(40);
  const email='hello@example.org';
  data.set('friend-invites-sent:'+person,JSON.stringify([{token:elsewhere,email,expiresAt:Date.now()+90_000}]));
  expect(await list()).toEqual({ok:true,sent:[]});
  const sent = await (await post({email})).json() as {token:string};
  expect(sent.token).toBeTruthy();
  expect(sent.token).not.toEqual(elsewhere);
  expect(await list()).toMatchObject({sent:[{token:sent.token,email}]});
  expect((await post({token:elsewhere,cancel:true})).status).toBe(404);
  expect((await post({token:sent.token,claim:true})).status).toBe(403);
  expect(await (await post({token:sent.token,resend:true})).json()).toMatchObject({resent:true,delivery:'logged'});
  expect((await post({token:sent.token,cancel:true})).status).toBe(200);
  expect(await list()).toEqual({ok:true,sent:[]});
  vi.unstubAllEnvs();
});
