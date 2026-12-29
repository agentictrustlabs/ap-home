import { describe, it, expect, vi } from 'vitest';
import worker, { createTrustWorker, type TrustWorkerEnv } from '../src/federated-trust-worker';

const hex = (digit:string, length=64) => ('0x' + digit.repeat(length)) as `0x${string}`;
const audience = hex('9',40);
const now = () => 1800000000000;
const t = now()/1000;
const post = (path:string, body:object) => new Request('https://trust.internal/'+path, {
  method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
});
async function publicKey() {
  const pair = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
  return { ...await crypto.subtle.exportKey('jwk',pair.publicKey) };
}

async function issuer(type:'EmailVerified'|'NameRegistered') {
  const email = type === 'EmailVerified';
  const address = hex(email?'1':'2',40);
  const host = type.toLowerCase()+'.example.invalid';
  const base = 'https://'+host+'/status/';
  const profile = {
    did:'did:web:'+host+':a:'+address, account:'eip155:100:'+address,
    keyId:'vc:'+type, publicKeyJwk:await publicKey(), typeId:'https://catalog.example.invalid/'+type,
    pins:{definitionDigest:hex(email?'1':'4'),policyDigest:hex(email?'2':'5')},
    rootDigest:hex(email?'3':'6'), frameworkDigest:hex('7'), lifetimeSeconds:300,
    context:Object.fromEntries(['holder','credentialProfile','definitionDigest','policyDigest','epoch','mailboxVerified']
      .map(term=>[term,'https://catalog.example.invalid/terms#'+term])),
    revocationList:base+'revocation', suspensionList:base+'suspension',
  };
  const pin = {
    keyId:'revision:'+type, publicKeyJwk:await publicKey(), tokenList:base+'token',
    tokenFacet:{type:'IssuerKeyFacetV1',subjectAgent:address,suite:'es256-sd-jwt',keyId:'sd:'+type,
      publicKeyJwk:await publicKey(),validFrom:new Date(now()-1000).toISOString(),credentialTypes:[profile.typeId]},
  };
  const facet = {subjectAgent:address,keyId:profile.keyId,suite:'es256-vc-jose',publicKeyJwk:profile.publicKeyJwk,
    credentialTypes:[profile.typeId]};
  const context = {kid:profile.did+'#'+profile.keyId,issuerDid:profile.did,issuerAddress:address};
  return {profile,pin,facet,context};
}

async function installation(paired=false) {
  const e = await issuer('EmailVerified'), n = await issuer('NameRegistered');
  const profiles = {EmailVerified:e.profile,...(paired?{NameRegistered:n.profile}:{})};
  const pins = {EmailVerified:e.pin,...(paired?{NameRegistered:n.pin}:{})};
  const revision = 'sample-revision';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(revision));
  const env: TrustWorkerEnv = {
    CHAIN_ID:'44', FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience,profiles}), FEDERATED_TRUST_PINS:JSON.stringify(pins),
    TRUST_FACETS:{resolveFacet:vi.fn(async ()=>({ok:true as const,facet:e.facet}))},
    TRUST_GRANTS:{resolveProtectedRole:vi.fn(async ()=>({decision:'deny' as const}))},
    TRUST_HEADS:{current:vi.fn(async ()=>({issuer:e.profile.account,sequence:4,checkedAt:t,freshUntil:t+60,
      revisionDigest:'sha256:'+Buffer.from(digest).toString('hex')}))},
    TRUST_PUBLICATIONS:{read:vi.fn(async ()=>({revision,issuedAt:t-1,expiresAt:t+60,
      lists:{revocation:'raw-r',suspension:'raw-s',token:'raw-t'}}))},
    TRUST_REVISIONS:{verifyStatusRevision:vi.fn(async ()=>false)},
    ...(paired?{TRUST_OWNERS:{verifyOwner:vi.fn(async ()=>true)},
      // The naming station's own readers. Nothing is shared with the email set.
      TRUST_NAME_FACETS:{resolveFacet:vi.fn(async ()=>({ok:true as const,facet:n.facet}))},
      TRUST_NAME_GRANTS:{resolveProtectedRole:vi.fn(async ()=>({decision:'deny' as const}))},
      TRUST_NAME_HEADS:{current:vi.fn(async ()=>null)},
      TRUST_NAME_PUBLICATIONS:{read:vi.fn(async ()=>{throw Error('unread');})},
      TRUST_NAME_REVISIONS:{verifyStatusRevision:vi.fn(async ()=>false)}}:{}),
  };
  return {env,e,n,profiles,pins};
}

describe('private trust Worker installation', () => {
  it('serves email alone, binds all three list bytes to a separate verifier and fails closed',async()=>{
    const {env,e,n}=await installation();
    const handler=createTrustWorker(env,now);
    const p=e.profile;
    const facet=await handler.fetch(post('facet',{keyId:p.keyId,context:e.context}));
    expect(facet.status).toBe(200);
    expect(env.TRUST_FACETS.resolveFacet).toHaveBeenCalledWith(p.keyId,e.context);
    const query={role:'issuer',subject:p.account,rootDigest:p.rootDigest,frameworkDigest:p.frameworkDigest,
      ...p.pins,purpose:'email.connect',audience,selectors:['mailboxVerified'],maxRetentionSeconds:0,
      onwardSharing:false,assurance:'independent-mailbox-control',now:t};
    const grant=await handler.fetch(post('grant',{type:'EmailVerified',query}));
    expect(await grant.json()).toEqual({decision:'indeterminate'});
    expect(env.TRUST_GRANTS.resolveProtectedRole).toHaveBeenCalledWith('EmailVerified',query);
    expect((await handler.fetch(post('status',{url:n.profile.revocationList}))).status).toBe(403);
    expect((await handler.fetch(post('owner',{}))).status).toBe(403);
    expect(env.TRUST_HEADS.current).not.toHaveBeenCalled();
    const failed=await handler.fetch(post('status',{url:p.revocationList}));
    expect(failed.status).toBe(403);
    expect(await failed.json()).toEqual({state:'refused'});
    expect(env.TRUST_HEADS.current).toHaveBeenCalledWith('EmailVerified',{...e.pin,issuer:p.account});
    expect(env.TRUST_PUBLICATIONS.read).toHaveBeenCalledWith('EmailVerified',4);
    expect(env.TRUST_REVISIONS.verifyStatusRevision).toHaveBeenCalledWith('sample-revision',{
      issuer:p.account,url:new URL(p.revocationList).origin+'/status/revision',
      keyId:e.pin.keyId,publicKeyJwk:e.pin.publicKeyJwk,nowSeconds:t,sequence:4,issuedAt:t-1,expiresAt:t+60,
      lists:{revocation:{url:p.revocationList,body:'raw-r'},suspension:{url:p.suspensionList,body:'raw-s'},
        token:{url:e.pin.tokenList,body:'raw-t'}},
    });
  });

  it('binds the independent owner reader only in paired mode',async()=>{
    const {env,n}=await installation(true);
    const handler=createTrustWorker(env,now);
    const owner={subject:'eip155:44:'+hex('4',40),name:'sample.me',epoch:3,operationId:hex('e'),nowSeconds:t};
    expect((await handler.fetch(post('facet',{keyId:n.profile.keyId,context:n.context}))).status).toBe(200);
    // Each station is read through its own bindings, chosen from the approved profiles.
    expect(env.TRUST_NAME_FACETS!.resolveFacet).toHaveBeenCalledWith(n.profile.keyId,n.context);
    expect(env.TRUST_FACETS.resolveFacet).not.toHaveBeenCalled();
    const {e}=await installation(true);
    void e;
    const query={role:'issuer',subject:n.profile.account,rootDigest:n.profile.rootDigest,frameworkDigest:n.profile.frameworkDigest,
      ...n.profile.pins,purpose:'name.register',audience,selectors:['name','epoch'],maxRetentionSeconds:0,
      onwardSharing:false,assurance:'finalized-registry-ownership',now:t};
    await handler.fetch(post('grant',{type:'NameRegistered',query}));
    expect(env.TRUST_NAME_GRANTS!.resolveProtectedRole).toHaveBeenCalledWith('NameRegistered',query);
    expect(env.TRUST_GRANTS.resolveProtectedRole).not.toHaveBeenCalled();
    await handler.fetch(post('status',{url:n.profile.revocationList}));
    expect(env.TRUST_NAME_HEADS!.current).toHaveBeenCalledWith('NameRegistered',{...(JSON.parse(env.FEDERATED_TRUST_PINS).NameRegistered),issuer:n.profile.account});
    expect(env.TRUST_HEADS.current).not.toHaveBeenCalled();
    // An email-only installation refuses naming bindings.
    const alone=await installation();
    expect(()=>createTrustWorker({...alone.env,TRUST_NAME_FACETS:env.TRUST_NAME_FACETS})).toThrow();
    expect(await (await handler.fetch(post('owner',owner))).json()).toEqual({verified:true});
    expect(env.TRUST_OWNERS!.verifyOwner).toHaveBeenCalledWith(owner);
    expect(()=>createTrustWorker({...env,TRUST_OWNERS:undefined})).toThrow();
    const email=await installation();
    expect(()=>createTrustWorker({...email.env,TRUST_OWNERS:env.TRUST_OWNERS})).toThrow();
  });

  it('requires all RPC methods, unique binding instances and complete public settings',async()=>{
    const {env}=await installation(true);
    for (const key of Object.keys(env).filter(k=>k.startsWith('TRUST_'))) {
      expect(()=>createTrustWorker({...env,[key]:undefined})).toThrow();
      expect(()=>createTrustWorker({...env,[key]:{}})).toThrow();
    }
    const combined={...env.TRUST_HEADS,...env.TRUST_PUBLICATIONS};
    expect(()=>createTrustWorker({...env,TRUST_HEADS:combined,TRUST_PUBLICATIONS:combined})).toThrow();
    const res=await worker.fetch(post('status',{}),{...env, FEDERATED_TRUST_PINS:'{bad-config'});
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({state:'unavailable'});
    expect(env.TRUST_HEADS.current).not.toHaveBeenCalled();
  });

  it('rejects mismatched profiles, substituted roles, private material and unknown fields before RPC',async()=>{
    const {env,e,n,profiles,pins}=await installation(true);
    const release=(profile:object)=>JSON.stringify({audience,profiles:{...profiles,EmailVerified:profile}});
    for(const patch of [
      {CHAIN_ID:'044'}, {FEDERATED_TRUST_PINS:JSON.stringify({EmailVerified:e.pin})},
      {FEDERATED_CREDENTIALS_PROFILE:release({...e.profile,tokenList:'token'})},
      {FEDERATED_CREDENTIALS_PROFILE:release({...e.profile,typeId:n.profile.typeId})},
      {FEDERATED_CREDENTIALS_PROFILE:release({...e.profile,pins:n.profile.pins})},
      {FEDERATED_CREDENTIALS_PROFILE:release({...e.profile,publicKeyJwk:{...e.profile.publicKeyJwk,d:'private'}})},
      {FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({profiles,audience:e.context.issuerAddress})},
      {FEDERATED_TRUST_PINS:JSON.stringify({...pins,EmailVerified:{...e.pin,tokenList:n.pin.tokenList}})},
      {FEDERATED_TRUST_PINS:JSON.stringify({...pins,EmailVerified:{...e.pin,privateKey:'unexpected'}})},
      {FEDERATED_TRUST_PINS:JSON.stringify({...pins,EmailVerified:{...e.pin,publicKeyJwk:n.profile.publicKeyJwk}})},
      {FEDERATED_TRUST_PINS:JSON.stringify({...pins,EmailVerified:{...e.pin,tokenFacet:n.pin.tokenFacet}})},
    ]) expect(()=>createTrustWorker({...env,...patch})).toThrow();
    expect(env.TRUST_FACETS.resolveFacet).not.toHaveBeenCalled();
  });

  // The member type is the naming station's second type (spec 465 §4).
  async function joined() {
    const i=await installation(true);
    const n=i.n.profile;
    const {mailboxVerified:_m,epoch:_e,...terms}=n.context;
    const member={...n,typeId:'https://catalog.example.invalid/EstateMember',
      pins:{definitionDigest:hex('a'),policyDigest:hex('b')},rootDigest:hex('c'),
      context:{...terms,estate:'https://catalog.example.invalid/terms#estate',origin:'https://catalog.example.invalid/terms#origin'}};
    // One shared token facet may list exactly the station's two types.
    const namePin={...i.n.pin,tokenFacet:{...i.n.pin.tokenFacet,credentialTypes:[n.typeId,member.typeId]}};
    const profiles={...i.profiles,EstateMember:member};
    const pins={...i.pins,NameRegistered:namePin,EstateMember:structuredClone(namePin)};
    const env={...i.env,FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience,profiles}),FEDERATED_TRUST_PINS:JSON.stringify(pins)};
    return {...i,env,member,profiles,pins,namePin};
  }

  it('routes the member type to the naming station and names that station for heads and publications',async()=>{
    const {env,n,member,namePin}=await joined();
    const handler=createTrustWorker(env,now);
    const query={role:'issuer',subject:member.account,rootDigest:member.rootDigest,frameworkDigest:member.frameworkDigest,
      ...member.pins,purpose:'estate.member',audience,selectors:['estate','origin'],maxRetentionSeconds:0,
      onwardSharing:false,assurance:'estate-attested-membership',now:t};
    expect(await (await handler.fetch(post('grant',{type:'EstateMember',query}))).json()).toEqual({decision:'indeterminate'});
    expect(env.TRUST_NAME_GRANTS!.resolveProtectedRole).toHaveBeenCalledWith('EstateMember',query);
    expect(env.TRUST_GRANTS.resolveProtectedRole).not.toHaveBeenCalled();
    expect((await handler.fetch(post('facet',{keyId:member.keyId,context:n.context}))).status).toBe(200);
    expect(env.TRUST_NAME_FACETS!.resolveFacet).toHaveBeenCalledWith(n.profile.keyId,n.context);
    expect(env.TRUST_FACETS.resolveFacet).not.toHaveBeenCalled();
    await handler.fetch(post('status',{url:member.revocationList}));
    expect(env.TRUST_NAME_HEADS!.current).toHaveBeenCalledWith('NameRegistered',{...namePin,issuer:member.account});
    expect(env.TRUST_HEADS.current).not.toHaveBeenCalled();
    expect(env.TRUST_OWNERS!.verifyOwner).not.toHaveBeenCalled();
  });

  it('installs the member type only as the naming issuer’s second type, and stays unchanged without it',async()=>{
    const {env,e,member,profiles,pins,namePin}=await joined();
    expect(()=>createTrustWorker(env,now)).not.toThrow();
    const release=(m:object,p:object=pins)=>({FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience,profiles:{...profiles,EstateMember:m}}),
      FEDERATED_TRUST_PINS:JSON.stringify(p)});
    for(const patch of [
      release({...member,account:e.profile.account,did:e.profile.did}),
      release({...member,keyId:'vc:Other'}),
      release({...member,publicKeyJwk:e.profile.publicKeyJwk}),
      release({...member,revocationList:member.revocationList.replace('status/','status/member/')}),
      release({...member,frameworkDigest:hex('8')}),
      release({...member,typeId:profiles.NameRegistered!.typeId}),
      release({...member,typeId:'https://catalog.example.invalid/Membership'}),
      release({...member,pins:profiles.NameRegistered!.pins}),
      release({...member,rootDigest:profiles.NameRegistered!.rootDigest}),
      release({...member,context:profiles.NameRegistered!.context}),
      release({...member,context:{...member.context,name:'https://catalog.example.invalid/terms#name'}}),
      release(member,{...pins,EstateMember:{...namePin,keyId:'revision:Other'}}),
      release(member,{...pins,EstateMember:{...namePin,tokenList:namePin.tokenList+'2'}}),
      release(member,{EmailVerified:pins.EmailVerified,NameRegistered:namePin}),
      // A third type on the shared facet, or the member type on the email issuer's facet.
      release(member,{...pins,NameRegistered:{...namePin,tokenFacet:{...namePin.tokenFacet,credentialTypes:[member.typeId,'https://catalog.example.invalid/Other']}}}),
      release(member,{...pins,EmailVerified:{...e.pin,tokenFacet:{...e.pin.tokenFacet,credentialTypes:[e.profile.typeId,member.typeId]}}}),
    ]) expect(()=>createTrustWorker({...env,...patch},now)).toThrow();
    // No naming type, no member type.
    const alone=await installation();
    expect(()=>createTrustWorker({...alone.env,FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience,
      profiles:{EmailVerified:alone.e.profile,EstateMember:member}}),
      FEDERATED_TRUST_PINS:JSON.stringify({EmailVerified:alone.e.pin,EstateMember:namePin})},now)).toThrow();
    // Without the member entries a member question is refused and names answer as before.
    const paired=await installation(true);
    const handler=createTrustWorker(paired.env,now);
    expect((await handler.fetch(post('grant',{type:'EstateMember',query:{}}))).status).toBe(403);
    expect(paired.env.TRUST_NAME_GRANTS!.resolveProtectedRole).not.toHaveBeenCalled();
  });
});

it('accepts only the name publisher when Home issues email locally', async () => {
  const {env,n,e}=await installation(true);
  const {TRUST_FACETS,TRUST_GRANTS,TRUST_HEADS,TRUST_PUBLICATIONS,TRUST_REVISIONS,...named}=env;
  const only = {...named, FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience,profiles:{NameRegistered:n.profile}}),
    FEDERATED_TRUST_PINS:JSON.stringify({NameRegistered:n.pin})} as TrustWorkerEnv;
  const handler=createTrustWorker(only,now);
  expect((await handler.fetch(post('facet',{keyId:n.profile.keyId,context:n.context}))).status).toBe(200);
  expect((await handler.fetch(post('facet',{keyId:e.profile.keyId,context:e.context}))).status).toBe(403);
  expect((await handler.fetch(post('status',{url:e.profile.revocationList}))).status).toBe(403);
  expect(()=>createTrustWorker({...only,TRUST_GRANTS},now)).toThrow();
  expect(()=>createTrustWorker({...only,TRUST_OWNERS:undefined},now)).toThrow();
});
