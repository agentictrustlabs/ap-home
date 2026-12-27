import { describe, it, expect, vi } from 'vitest';
import { buildStatusListCredential, createStatusBitstring, encodeStatusList, issueVcJwt } from '@agenticprimitives/verifiable-credentials';
import { buildStatusListToken, createTokenStatusList } from '@agenticprimitives/privacy-credentials';
import { createFederatedTrust, type FederatedTrustOptions } from '../src/federated-trust';

const hex = (x: string, n = 64) => ('0x' + x.repeat(n)) as `0x${string}`;
const t = 1800000000;
const iso = (sec: number) => new Date((t + sec) * 1000).toISOString();
const audience = hex('9', 40);
const owner = {subject:'eip155:44:' + hex('7',40), name:'sample.me', epoch:1, operationId:hex('f'), nowSeconds:t};
async function key() {
  const keys = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
  const jwk = { ...await crypto.subtle.exportKey('jwk', keys.publicKey) };
  const sign = async (bytes:Uint8Array) => new Uint8Array(
    await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},keys.privateKey,new Uint8Array(bytes)));
  return { jwk, sign };
}
async function issuer(n: string) {
  const address = hex(n,40);
  const host = 'issuer' + n + '.example';
  const base = 'https://' + host + '/status/';
  const vc = await key(), token = await key(), revision = await key();
  const profile = {
    account:'eip155:100:' + address, did:'did:web:' + host + ':a:' + address,
    keyId:'issuer-key:vc-jose:' + n, publicKeyJwk:vc.jwk, typeId:'https://catalog.example/' + n, context:{},
    pins:{definitionDigest:hex('a'), policyDigest:hex('b')}, rootDigest:hex('c'), frameworkDigest:hex('d'),
    lifetimeSeconds:600, revocationList:base + 'revocation', suspensionList:base + 'suspension',
  };
  const facet = { subjectAgent:address, suite:'es256-vc-jose', keyId:profile.keyId, publicKeyJwk:vc.jwk,
    credentialTypes:[profile.typeId] };
  const pin = {
    keyId:'revision:' + n, publicKeyJwk:revision.jwk, tokenList:base + 'token',
    tokenFacet:{type:'IssuerKeyFacetV1' as const, subjectAgent:address, validFrom:iso(-1),
      publicKeyJwk:token.jwk, keyId:'issuer-key:sd-jwt:' + n, suite:'es256-sd-jwt' as const},
  };
  async function list(purpose: 'revocation'|'suspension') {
    const body = buildStatusListCredential({issuerDid:profile.did, purpose, listId:base + purpose,
      encodedList:await encodeStatusList(createStatusBitstring()), validFrom:iso(-1), validUntil:iso(60)});
    return issueVcJwt(body, {facet, signer:{alg:'ES256',sign:vc.sign}});
  }
  async function lists() {
    return {
      revocation:await list('revocation'), suspension:await list('suspension'),
      token:await buildStatusListToken({ uri:pin.tokenList, keyId:pin.tokenFacet.keyId,
        list:createTokenStatusList(), issuedAt:t-1, expiresAt:t+60,
        sign:async bytes=>Buffer.from(await token.sign(bytes)).toString('base64url') }),
    };
  }
  return {profile, pin, facet, lists};
}
async function fixture() {
  const email = await issuer('1'), name = await issuer('2');
  const p = email.profile;
  const revision = 'test-publication';
  const head = {issuer:p.account, sequence:2, checkedAt:t, freshUntil:t+60,
    revisionDigest:'sha256:' + Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(revision))).toString('hex')};
  const grant = {decision:'match' as const, leafDigest:hex('8'), checkedAt:t, freshUntil:t+30,
    path:[{subject:'eip155:100:'+hex('3',40), role:'accreditor'}, {subject:p.account, role:'issuer'}]};
  const opts: FederatedTrustOptions = {
    audience, holderChainId:44, now:()=>t*1000,
    profiles:{EmailVerified:p, NameRegistered:name.profile},
    readers:{
      resolveFacet:vi.fn(async ()=>({ok:true as const,facet:email.facet})),
      resolveProtectedRole:vi.fn(async ()=>grant),
      verifyOwner:vi.fn(async req=>req.subject===owner.subject && req.epoch===owner.epoch &&
        req.operationId===owner.operationId && req.name===owner.name && req.nowSeconds===t),
    },
    publication:{
      pins:{ EmailVerified:email.pin, NameRegistered:name.pin },
      current:vi.fn(async ()=>head),
      read:vi.fn(async ()=>({revision, issuedAt:t-1, expiresAt:t+60, lists:await email.lists()})),
      // The Studio fixture exercises real Core signed revisions. Here isolate
      // every independent pin/head check even when the revision port says yes.
      verifyStatusRevision:vi.fn(async ()=>true),
    },
  };
  const context = {issuerAddress:email.facet.subjectAgent, issuerDid:p.did, kid:p.did + '#' + p.keyId};
  const query = {role:'issuer', subject:p.account, rootDigest:p.rootDigest, frameworkDigest:p.frameworkDigest,
    ...p.pins, purpose:'email.connect', audience, selectors:['mailboxVerified'], maxRetentionSeconds:0,
    onwardSharing:false, assurance:'independent-mailbox-control', now:t};
  const service = createFederatedTrust(opts);
  const post = (path:string, data:object) => service.fetch(new Request('https://trust.internal/'+path,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
  }));
  return { opts, post, head, p, context, query, grant, email, name };
}

describe('private federated trust reader', () => {
  it('keeps the complete email trust chain and refuses an unconfigured name service', async () => {
    const {opts, query, p, context, name} = await fixture();
    delete opts.profiles.NameRegistered;
    expect(() => createFederatedTrust(opts)).toThrow();
    delete opts.publication.pins.NameRegistered;
    const reader = createFederatedTrust(opts);
    const call = (path:string, data:object) => reader.fetch(new Request('https://trust.internal/'+path, {
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
    }));
    expect((await call('facet', {keyId:p.keyId,context})).status).toBe(200);
    expect((await call('grant', {type:'EmailVerified',query})).status).toBe(200);
    expect((await call('status', {url:p.revocationList})).status).toBe(200);
    expect((await call('status', {url:name.profile.revocationList})).status).toBe(403);
    expect((await call('grant', {type:'NameRegistered',query})).status).toBe(403);
    expect((await call('owner', owner)).status).toBe(403);
    expect(opts.readers.verifyOwner).not.toHaveBeenCalled();
    expect(opts.readers.resolveProtectedRole).toHaveBeenCalledTimes(1);
  });
  it('accepts only the pinned live facet and strips reader diagnostics', async () => {
    const {post, p, context, opts, email, name} = await fixture();
    const keyId = p.keyId;
    for (const delta of [{kid:keyId}, {issuerDid:name.profile.did}, {issuerAddress:hex('0',40)}, {url:'https://other.example'}])
      expect((await post('facet',{keyId,context:{...context,...delta}})).status).toBe(403);
    expect(opts.readers.resolveFacet).not.toHaveBeenCalled();
    const res = await post('facet',{keyId,context});
    expect(await res.json()).toMatchObject({ok:true,facet:{keyId}});
    expect(res.headers.get('cache-control')).toBe('no-store');
    email.facet.publicKeyJwk = name.profile.publicKeyJwk;
    expect((await post('facet',{keyId,context})).status).toBe(403);
  });
  it('rejects private key material, shared keys and foreign list URLs in configuration', async () => {
    const {opts, p, name} = await fixture();
    const pin = opts.publication.pins.EmailVerified;
    pin.publicKeyJwk.d = 'private';
    expect(()=>createFederatedTrust(opts)).toThrow();
    delete pin.publicKeyJwk.d;
    p.revocationList = 'https://other.example/status/revocation';
    expect(()=>createFederatedTrust(opts)).toThrow();
    p.revocationList = 'https://issuer1.example/status/revocation';
    pin.publicKeyJwk = name.profile.publicKeyJwk;
    expect(()=>createFederatedTrust(opts)).toThrow();
  });
  it('never passes a caller-supplied URL to a reader', async () => {
    const {opts, post, p} = await fixture();
    for (const url of ['https://localhost/status', 'http://127.0.0.1', p.revocationList+'?x',p.suspensionList+'#',
      p.suspensionList+'/..', opts.publication.pins.EmailVerified.tokenList])
      expect((await post('status',{url})).status).toBe(403);
    expect(opts.publication.current).not.toHaveBeenCalled();
    expect(opts.publication.read).not.toHaveBeenCalled();
  });
  it('returns both signed lists from one projection bounded by the final authenticated head', async () => {
    const {opts, head, p} = await fixture();
    const pub = opts.publication;
    const service = createFederatedTrust(opts);
    const get = ()=>service.fetch(new Request('https://trust.internal/status',{
      method:'POST', headers:{'content-type':'application/json','x-ap-status-pair':'1'},
      body:JSON.stringify({url:p.suspensionList}),
    }));
    vi.mocked(pub.current).mockResolvedValueOnce(head).mockResolvedValueOnce({...head,freshUntil:t+7});
    const res = await get();
    expect(res.status).toBe(200);
    const {lists} = await vi.mocked(pub.read).mock.results[0].value;
    expect(await res.json()).toEqual({revocation:lists.revocation,suspension:lists.suspension,freshUntil:t+7});
    expect(pub.current).toHaveBeenCalledTimes(2);
    expect(pub.read).toHaveBeenCalledTimes(1);
    expect(pub.verifyStatusRevision).toHaveBeenCalledTimes(1);
    vi.mocked(pub.current).mockResolvedValueOnce(head).mockResolvedValueOnce({...head,sequence:3});
    expect((await get()).status).toBe(403);
  });

  it('requires a complete signed set under the unchanged authenticated head', async () => {
    const {opts, post, p, head} = await fixture();
    const pub = opts.publication;
    const get = ()=>post('status',{url:p.revocationList});
    const batch = await pub.read('EmailVerified',2);
    vi.mocked(pub.read).mockResolvedValue(batch);
    expect(await (await get()).json()).toEqual({jwt:batch.lists.revocation});
    expect(pub.verifyStatusRevision).toHaveBeenCalledWith(batch.revision,expect.objectContaining({
      sequence:2, issuer:p.account, keyId:pub.pins.EmailVerified.keyId,
      lists:{ revocation:{url:p.revocationList,body:batch.lists.revocation},
        suspension:{url:p.suspensionList,body:batch.lists.suspension},
        token:{url:pub.pins.EmailVerified.tokenList,body:batch.lists.token} },
    }));
    for (const bad of [null, {...head, freshUntil:t}, {...head, checkedAt:t+1},
      {...head, issuer:'other'}, {...head, revisionDigest:'sha256:'+'1'.repeat(64)}]) {
      vi.mocked(pub.current).mockResolvedValueOnce(bad);
      expect((await get()).status).toBe(403);
    }
    vi.mocked(pub.current).mockResolvedValueOnce(head).mockResolvedValueOnce({...head,sequence:3});
    expect((await get()).status).toBe(403);
    vi.mocked(pub.verifyStatusRevision).mockResolvedValueOnce(false);
    expect((await get()).status).toBe(403);
    for (const field of ['suspension','token'] as const) {
      vi.mocked(pub.read).mockResolvedValueOnce({...batch,lists:{...batch.lists,[field]:'unverified'}});
      expect((await get()).status).toBe(403);
    }
  });
  it('restricts grant scope and rechecks after a clock rollover', async () => {
    const {opts, post, query, grant} = await fixture();
    const ask = (delta:object={})=>post('grant',{type:'EmailVerified',query:{...query,...delta}});
    for (const delta of [{now:t-31},{now:t+1},{role:'verifier'}, {selectors:['email']}, {purpose:'name.register'},
      {rootDigest:hex('f')},{audience:hex('4',40)},{onwardSharing:true},{extra:1}])
      expect((await ask(delta)).status).toBe(403);
    expect(opts.readers.resolveProtectedRole).not.toHaveBeenCalled();
    expect(await (await ask()).json()).toEqual(grant);
    vi.mocked(opts.readers.resolveProtectedRole).mockResolvedValueOnce({...grant,checkedAt:t-1})
      .mockResolvedValueOnce({decision:'deny'});
    expect((await ask({now:t-1})).status).toBe(403);
    expect(opts.readers.resolveProtectedRole).toHaveBeenLastCalledWith('EmailVerified',query);
  });
  it('uses local time and exact chain, holder, operation, name and epoch', async () => {
    const {post, opts} = await fixture();
    for (const delta of [{subject:'eip155:45:'+hex('7',40)}, {name:'sample.me.'}, {operationId:hex('0')},
      {nowSeconds:t-31}, {epoch:1.25}, {rpc:'https://issuer1.example'}])
      expect((await post('owner',{...owner,...delta})).status).toBe(403);
    expect(opts.readers.verifyOwner).not.toHaveBeenCalled();
    expect(await (await post('owner',{...owner, nowSeconds:t-1})).json()).toEqual({verified:true});
    for (const delta of [{name:'other.me'}, {epoch:2}, {operationId:hex('e')}, {subject:'eip155:44:'+hex('8',40)}])
      expect(await (await post('owner',{...owner,...delta})).json()).toEqual({verified:false});
  });
  it('lets the member type share the naming issuer only when every shared value is equal', async () => {
    const {opts, name, email} = await fixture();
    const member = {...name.profile, typeId:'https://catalog.example/member',
      pins:{definitionDigest:hex('5'), policyDigest:hex('6')}, rootDigest:hex('7')};
    const build = (profile: object = {}, pin: object = {}, other: object = {}) => createFederatedTrust({...opts,
      profiles:{...opts.profiles, EstateMember:{...member, ...profile}, ...other},
      publication:{...opts.publication, pins:{...opts.publication.pins, EstateMember:{...structuredClone(name.pin), ...pin}}}});
    expect(() => build()).not.toThrow();
    const third = await issuer('5');
    // Partial sharing, a different key or list, the same definition, or no naming type at all.
    for (const [profile, pin] of [
      [{account:third.profile.account, did:third.profile.did}, {}],
      [{keyId:'issuer-key:vc-jose:other'}, {}],
      [{publicKeyJwk:third.profile.publicKeyJwk}, {}],
      [{revocationList:third.profile.revocationList}, {}],
      [{suspensionList:name.profile.suspensionList.replace('suspension', 'suspended')}, {}],
      [{frameworkDigest:hex('e')}, {}],
      [{typeId:name.profile.typeId}, {}],
      [{pins:name.profile.pins}, {}],
      [{rootDigest:name.profile.rootDigest}, {}],
      [{}, {keyId:'revision:other'}],
      [{}, {publicKeyJwk:third.pin.publicKeyJwk}],
      [{}, {tokenList:name.pin.tokenList + '2'}],
      [{}, {tokenFacet:{...name.pin.tokenFacet, keyId:'issuer-key:sd-jwt:other'}}],
    ] as const) expect(() => build(profile, pin)).toThrow();
    // The member type never shares with the email issuer, and no other pair may share anything.
    expect(() => build({...email.profile, typeId:member.typeId, pins:member.pins, rootDigest:member.rootDigest}, structuredClone(email.pin))).toThrow();
    expect(() => build({}, {}, {NameRegistered:undefined})).toThrow();
    expect(() => createFederatedTrust({...opts, profiles:{...opts.profiles, NameRegistered:{...name.profile, publicKeyJwk:email.profile.publicKeyJwk}}})).toThrow();
    expect(() => createFederatedTrust({...opts, profiles:{...opts.profiles, NameRegistered:{...email.profile, typeId:name.profile.typeId}},
      publication:{...opts.publication, pins:{...opts.publication.pins, NameRegistered:email.pin}}})).toThrow();
    // A profile without its pin, or a pin without its profile.
    expect(() => createFederatedTrust({...opts, profiles:{...opts.profiles, EstateMember:member}})).toThrow();
    expect(() => createFederatedTrust({...opts, publication:{...opts.publication, pins:{...opts.publication.pins, EstateMember:name.pin}}})).toThrow();
  });
  it('answers the member grant under its own scope and lists the member type only when the live facet does', async () => {
    const {opts, name, grant, query} = await fixture();
    const member = {...name.profile, typeId:'https://catalog.example/member',
      pins:{definitionDigest:hex('5'), policyDigest:hex('6')}, rootDigest:hex('7')};
    const live = {...name.facet, credentialTypes:[name.profile.typeId, member.typeId]};
    vi.mocked(opts.readers.resolveFacet).mockImplementation(async () => ({ok:true as const, facet:live}));
    vi.mocked(opts.readers.resolveProtectedRole).mockImplementation(async () =>
      ({...grant, path:[grant.path[0]!, {subject:member.account, role:'issuer'}]}));
    const reader = createFederatedTrust({...opts, profiles:{...opts.profiles, EstateMember:member},
      publication:{...opts.publication, pins:{...opts.publication.pins, EstateMember:structuredClone(name.pin)},
        read:vi.fn(async ()=>({revision:'test-publication', issuedAt:t-1, expiresAt:t+60, lists:await name.lists()}))}});
    const post = (path:string, data:object, headers:Record<string,string> = {}) => reader.fetch(new Request('https://trust.internal/'+path,{
      method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data)}));
    const mine = {role:'issuer', subject:member.account, rootDigest:member.rootDigest, frameworkDigest:member.frameworkDigest,
      ...member.pins, purpose:'estate.member', audience, selectors:['estate','origin'], maxRetentionSeconds:0,
      onwardSharing:false, assurance:'estate-attested-membership', now:t};
    expect((await post('grant', {type:'EstateMember', query:mine})).status).toBe(200);
    expect(opts.readers.resolveProtectedRole).toHaveBeenLastCalledWith('EstateMember', mine);
    // The naming scope, the naming pins or the email scope do not obtain the member grant, nor the reverse.
    for (const delta of [{purpose:'name.register'}, {selectors:['name','epoch']}, {assurance:'finalized-registry-ownership'},
      {definitionDigest:name.profile.pins.definitionDigest}, {rootDigest:name.profile.rootDigest}, {purpose:'email.connect'}])
      expect((await post('grant', {type:'EstateMember', query:{...mine, ...delta}})).status).toBe(403);
    expect((await post('grant', {type:'NameRegistered', query:mine})).status).toBe(403);
    expect((await post('grant', {type:'EstateMember', query})).status).toBe(403);
    expect((await post('grant', {type:'Other', query:mine})).status).toBe(403);
    expect(opts.readers.resolveProtectedRole).toHaveBeenCalledTimes(1);
    // One issuer key, two approved types.
    const context = {issuerAddress:name.facet.subjectAgent, issuerDid:member.did, kid:member.did + '#' + member.keyId};
    expect((await (await post('facet', {keyId:member.keyId, context})).json()).facet.credentialTypes).toEqual([name.profile.typeId, member.typeId]);
    live.credentialTypes = [name.profile.typeId];
    expect((await (await post('facet', {keyId:member.keyId, context})).json()).facet.credentialTypes).toEqual([name.profile.typeId]);
    live.credentialTypes = [member.typeId];
    expect((await post('facet', {keyId:member.keyId, context})).status).toBe(403);
    // The shared lists are read once, as the naming station's publication.
    live.credentialTypes = [name.profile.typeId, member.typeId];
    vi.mocked(opts.publication.current).mockImplementation(async () => ({issuer:member.account, sequence:2, checkedAt:t, freshUntil:t+60,
      revisionDigest:'sha256:' + Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('test-publication'))).toString('hex')}));
    expect((await post('status', {url:member.revocationList}, {'x-ap-status-pair':'1'})).status).toBe(200);
    expect(vi.mocked(opts.publication.current).mock.calls.every(call => call[0] === 'NameRegistered')).toBe(true);
    // There is no chain owner question for a member.
    expect(opts.readers.verifyOwner).not.toHaveBeenCalled();
  });
});
