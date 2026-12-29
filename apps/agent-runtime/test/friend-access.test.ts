import { afterEach, describe, expect, it, vi } from 'vitest';
import { friendAccess, relationshipView } from '../src/friend-access.js';
import { friendOfferRecordType, legacyOfferRecordType } from '../src/friend-offers.js';
import type { FriendsDeps } from '../src/friends.js';
import { PresenceDO } from '../src/presence-do.js';
import app from '../src/index.js';

const me = '0x' + 'a'.repeat(40), bob = '0x' + 'b'.repeat(40), cara = '0x' + 'c'.repeat(40);
const client = 'saltexchange';
const who = {sa: me, app: client};
const offer = (offeredTo: string, status = 'standing') => ({
  type: 'ap.friend-offer.v1', offeredTo, friendType: 'friend', delegation: {signature:'private'},
  grantDigest:'private', status, offeredAt:1_700_000_000_000,
});

vi.mock('../src/custody-oidc.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/custody-oidc.js')>(),
  verifyHomeSession: async (token: string) => token === 'my-session'
    ? {ok:true,sa:'0x'+'a'.repeat(40)} : {ok:false,status:401,error:'not a Home session'},
  verifyRelyingIdToken: async () => ({ok:true,clientId:'saltexchange',sa:'0x'+'a'.repeat(40)}),
}));

function setup() {
  const stores = new Map<string, Map<string,unknown>>();
  const env = {ESTATE_ID:'faithnet', CHAIN_ID:'34348', PRESENCE:{
    idFromName:(id:string) => id,
    get:(id:string) => {
      if (!stores.has(id)) stores.set(id,new Map());
      const storage = stores.get(id)!;
      const object = new PresenceDO({storage:{
        get:async(k:string) => storage.get(k),
        put:async(k:string,v:unknown) => storage.set(k,v),
        delete:async(k:string) => storage.delete(k),
      }} as unknown as DurableObjectState);
      return {fetch:(url:string, init:RequestInit) => object.fetch(new Request(url,init))};
    },
  } as unknown as DurableObjectNamespace};
  const records = new Map<string,unknown>([
    [friendOfferRecordType(bob),{...offer(bob),mutual:true}],
    [friendOfferRecordType(cara),offer(cara)],
  ]);
  let reply: unknown = offer(me);
  const deps: FriendsDeps = {
    survey: async () => [...records.keys()].map(recordType => ({recordType})),
    readRecords: async () => Object.fromEntries(records),
    readSubjectRecord: async (person,key) => {
      if (person === bob && key === friendOfferRecordType(me)) return reply;
      if (person === bob && key === legacyOfferRecordType(me)) return offer(me);
      if (person === bob && key === 'impact-profile') return {contact:{firstName:'Bob',photo:'data:image/png;base64,YQ=='}};
      return null;
    },
    nameOf: async a => a === bob ? 'bob.me' : 'cara.me',
    writeSubjectRecord: vi.fn(() => {throw Error('No writes');}),
  };
  return {env,deps,stores,records,setReply:(v:unknown) => {reply=v;}};
}
afterEach(()=>vi.useRealTimers());

describe('app relationship projections', () => {
  it('prevents a relying token from retrieving private network approval status',async()=>{
    const {env} = setup();
    const result=await app.fetch(new Request('https://a2a.test/presence/network-consent?app=saltexchange',
      {headers:{authorization:'Bearer app-token'}}),env as never);
    expect(result.status).toBe(401);
    expect(result.headers.get('cache-control')).toContain('no-store');
  });
  it('requires a Home session and explicit choice even for the allowed app',async()=>{
    const {env} = setup();
    const call = async(token:string, body?:unknown, target=client) => app.fetch(new Request(
      'https://a2a.test/presence/friend-requests?app='+target,
      {headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body ? {method:'POST',body:JSON.stringify(body)}:{})},
    ),env as never);
    expect((await call('app-token',{allow:true})).status).toBe(401);
    expect((await call('my-session',{allow:'yes'})).status).toBe(400);
    expect((await call('my-session',{allow:true},'unlisted')).status).toBe(403);
    expect(await (await call('my-session')).json()).toMatchObject({ok:true,until:0});
    expect((await call('my-session',{allow:true,person:bob})).status).toBe(200);
    expect(await friendAccess(env,me,client)).toBeGreaterThan(Date.now());
    expect(await friendAccess(env,bob,client)).toBe(0);
    expect(await (await call('my-session',{allow:false})).json()).toMatchObject({ok:true,until:0});
  });
  it('scopes the pending list by estate, person and app, expires the window and stores only the expiry',async()=>{
    vi.useFakeTimers();
    const {env,deps,stores} = setup();
    const read = () => relationshipView(env,deps,who,'relationships');
    const before = await read();
    expect(before).toMatchObject({requestsAtHome:true,coverage:'partial',friends:[{agent:bob,checked:true}]});
    expect(before).not.toHaveProperty('requested');
    expect(await friendAccess({...env,ESTATE_ID:'other'},me,client,true)).toBeNull();
    expect(await relationshipView(env,deps,{...who,app:'other'},'relationships')).toBeNull();
    expect(await friendAccess(env,me,client,true)).toBe(Date.now()+3_600_000);
    expect(await friendAccess(env,bob,client)).toBe(0);
    expect(await read()).toMatchObject({requests:[],requested:[{agent:cara}],ended:[]});
    expect([...stores.get(me)!.values()]).toEqual([Date.now()+3_600_000]);
    await friendAccess(env,me,client,false);
    expect(await read()).toMatchObject({requestsAtHome:true});
    await friendAccess(env,me,client,true);
    vi.advanceTimersByTime(3_600_001);
    expect(await read()).toMatchObject({requestsAtHome:true});
    expect(stores.get(me)!.size).toBe(0);
    expect(deps.writeSubjectRecord).not.toHaveBeenCalled();
  });
  it('does not use a mismatched offer key or a legacy payload as fresh evidence',async()=>{
    const {env,deps,records}=setup();
    for(const unsafe of [offer(cara),{...offer(bob),type:'ap.contact.v1',contact:bob,role:'friend',status:'contact'}]) {
      records.set(friendOfferRecordType(bob),unsafe);
      expect(await relationshipView(env,deps,who,'mutual')).toMatchObject({friends:[]});
    }
  });
  it('requires both current offers for sharing and omits requests, display evidence, photos and private grants',async()=>{
    const {env,deps,setReply} = setup();
    const read = () => relationshipView(env,deps,who,'mutual');
    expect(await read()).toEqual({ok:true,view:'mutual',person:me,friends:[{agent:bob,name:'bob.me',profileName:'Bob'}]});
    for (const reply of [offer(me,'withdrawn'),offer(cara),null]) {
      setReply(reply);
      expect(await read()).toMatchObject({friends:[]});
    }
    expect(await relationshipView(env,deps,who,'relationships')).toMatchObject({friends:[{agent:bob,checked:false}]});
  });
});
