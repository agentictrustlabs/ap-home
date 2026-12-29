// Spec 461 §3.3 / §5 — the estate issuer's DID document and status lists, as the runtime serves them (issuer-publish.ts).
// A local P-256 key stands in for the key vault's issuing key; the chain is a liveness port. What is asserted is what a
// stranger's verifier would check: the document matches the chain view, each list is signed by ITS facet, fresh, and
// at least 131,072 entries; a list the vault cannot sign is refused in words, never signed by another key.
import { describe, expect, it, vi } from 'vitest';
import { LocalEs256Signer } from '@agenticprimitives/key-custody';
import { verifyIssuerDidDocument, issuerDidWeb } from '@agenticprimitives/registry-kit';
import { issueStatusRevision,credentialStatusHead,credentialDigestOf, checkBitstringStatus, decodeStatusList, verifyStatusListJwt } from '@agenticprimitives/verifiable-credentials';
import { checkTokenStatus } from '@agenticprimitives/privacy-credentials';
import { computeFacetHash } from '@agenticprimitives/privacy-credentials';
import {
  estateIssuerFacet, facetAnchor, facetDigestOf, issuerDidChainView, statusListUrl, type EstateIssuerSuite, type EstateIssuerV1, type FacetLiveness,
} from '@ap-home/shared/estate-issuer';
import type { RevisionCustody } from '../../src/issuer-status-set.js';
import { createStatusPublisher, issuerPublishDeps, resignDueStatusLists, serveIssuerDid, serveIssuerStatus, type CachedStatusList, type IssuerPublishDeps } from '../../src/issuer-publish.js';

const AGENT = '0x964d26fb9bb5abac4350fdd138a47dcdf2ee657f';
const REGISTRY = '0xe135d506b9a9b62e0b5d4f682212c7224aa6566f';
const HOME = 'https://test-one-home.vercel.app';
const NOW = Date.parse('2026-12-21T12:00:00Z');

async function localKey() {
  // Match the key service's low-S ES256 output for the real custody client.
  const service = LocalEs256Signer.generate();
  const jwk = service.publicJwk();
  const signed: Uint8Array[] = [];
  const signer = {
    alg: 'ES256' as const,
    sign: async (message: Uint8Array) => { signed.push(message); return service.sign(message); },
    publicJwk: () => ({ x: jwk.x, y: jwk.y }),
  };
  return { jwk, signer, signed };
}
type LocalKey = Awaited<ReturnType<typeof localKey>>;

async function issuerWith(keys: Record<EstateIssuerSuite, LocalKey>): Promise<EstateIssuerV1> {
  const facets = [];
  for (const suite of ['es256-vc-jose', 'es256-sd-jwt'] as const) {
    const facet = estateIssuerFacet({ homeOrigin: 'https://home.example', agent: AGENT, estate: 'test-one', suite, publicKeyJwk: keys[suite].jwk, validFrom: '2026-12-21T00:00:00.000Z' });
    const facetHash = await computeFacetHash(facet);
    const anchor = facetAnchor({ agent: AGENT, facetDigest: facetDigestOf(facetHash), chainId: 34348, attestationRegistry: REGISTRY });
    facets.push({ suite, akcsKeyId: `akcs-${suite}`, document: { facet, facetHash, signature: '0x01' as const }, attestation: anchor.uid });
  }
  return { type: 'ap.estate-issuer.v1', statusMode: 'bootstrap', agent: AGENT, chainId: 34348, attestationRegistry: REGISTRY, facets };
}

function memoryCache() {
  const m = new Map<string, CachedStatusList>();
  return { m, cache: { get: async (u: string) => m.get(u) ?? null, put: async (u: string, l: CachedStatusList) => { m.set(u, l); } } };
}

async function setup(over: Partial<IssuerPublishDeps> = {}, liveIds?: string[]) {
  const keys = { 'es256-vc-jose': await localKey(), 'es256-sd-jwt': await localKey() };
  const issuer = await issuerWith(keys);
  const live: FacetLiveness[] = issuer.facets.map((f) => (!liveIds || liveIds.includes(f.document.facet.keyId)
    ? { keyId: f.document.facet.keyId, live: true as const, facet: f.document.facet }
    : { keyId: f.document.facet.keyId, live: false as const, reason: 'issuer_binding_invalid' }));
  const { m, cache } = memoryCache();
  let now = NOW;
  const deps: IssuerPublishDeps = {
    issuer, homeOrigin: HOME, liveness: async () => live, cache,
    signerFor: async (f) => ({ signer: keys[f.suite].signer }),
    now: () => now,
    ...over,
  };
  return { deps, keys, issuer, live, m, setNow: (t: number) => { now = t; } };
}

const facetOf = (issuer: EstateIssuerV1, suite: EstateIssuerSuite) => issuer.facets.find((f) => f.suite === suite)!;

describe('the issuer DID document (spec 461 §5)', () => {
  it('is generated from the chain view: did:web on the Home host, one verification method per LIVE facet', async () => {
    const { deps, issuer, live } = await setup();
    const r = await serveIssuerDid(deps, AGENT);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe('application/did+json');
    const doc = JSON.parse(r.body);
    expect(doc.id).toBe(`did:web:test-one-home.vercel.app:a:${AGENT}`);
    expect(doc.verificationMethod.map((v: { id: string }) => v.id.split('#')[1]).sort()).toEqual(issuer.facets.map((f) => f.document.facet.keyId).sort());
    expect(doc.alsoKnownAs).toEqual([`eip155:34348:${AGENT}`]);
    expect(doc.service).toEqual([{ id: `${doc.id}#status`, type: 'CredentialStatus', serviceEndpoint: `${HOME}/status` }]);
    // What the build's check does: the same chain view, and the registry-kit verifier accepts the served document.
    expect(verifyIssuerDidDocument(doc, Object.assign(issuerDidChainView(issuer, live, HOME), { expectedIssuerDid: issuerDidWeb(new URL(HOME).host, issuer.agent) }))).toMatchObject({ ok: true, issuer: AGENT });
    expect(JSON.stringify(doc)).not.toMatch(/"d"\s*:/);
  });

  it('leaves out a facet the chain does not hold live, and the old document no longer verifies', async () => {
    const vcJose = 'issuer-key:vc-jose:test-one-connect-1';
    const { deps, issuer, live } = await setup({}, [vcJose]);
    const doc = JSON.parse((await serveIssuerDid(deps, AGENT)).body);
    expect(doc.verificationMethod.map((v: { id: string }) => v.id.split('#')[1])).toEqual([vcJose]);
    const allLive = issuer.facets.map((f) => ({ keyId: f.document.facet.keyId, live: true as const, facet: f.document.facet }));
    expect(verifyIssuerDidDocument(doc, Object.assign(issuerDidChainView(issuer, allLive, HOME), { expectedIssuerDid: issuerDidWeb(new URL(HOME).host, issuer.agent) }))).toMatchObject({ ok: false, reason: 'document_mismatch' });
    expect(verifyIssuerDidDocument(doc, Object.assign(issuerDidChainView(issuer, live, HOME), { expectedIssuerDid: issuerDidWeb(new URL(HOME).host, issuer.agent) })).ok).toBe(true);
  });

  it('answers only for its own issuer, and says when the chain cannot be read (never an empty document)', async () => {
    const { deps } = await setup();
    expect((await serveIssuerDid(deps, '0x' + '1'.repeat(40))).status).toBe(404);
    expect((await serveIssuerDid(deps, 'not-an-address')).status).toBe(404);
    const down = await setup({ liveness: async () => [{ keyId: 'issuer-key:vc-jose:test-one-connect-1', live: false, reason: 'unreadable: rpc down' }] });
    const r = await serveIssuerDid(down.deps, AGENT);
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body)).toMatchObject({ error: 'chain_unavailable' });
  });
});

describe('the issuer status lists (spec 461 §3)', () => {
  it('signs an empty Bitstring list on a miss: signed by its OWN facet, valid 48 hours, ≥ 131,072 entries', async () => {
    const { deps, issuer, m } = await setup();
    const facet = facetOf(issuer, 'es256-vc-jose');
    const url = statusListUrl(HOME, facet.document.facet.keyId, 'revocation');
    const r = await serveIssuerStatus(deps, new URL(url).pathname);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe('application/vc+jwt');
    const did = `did:web:test-one-home.vercel.app:a:${AGENT}`;
    const v = await verifyStatusListJwt(r.body, { facet: facet.document.facet as never, kid: `${did}#${facet.document.facet.keyId}`, issuerDid: did, listUrl: url, nowMs: NOW });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(Date.parse(v.list.validUntil) - Date.parse(v.list.validFrom)).toBe(48 * 3600 * 1000);
    expect((await decodeStatusList(v.list.credentialSubject.encodedList)).length * 8).toBeGreaterThanOrEqual(131_072);
    const entry = { id: `${url}#77`, type: 'BitstringStatusListEntry' as const, statusPurpose: 'revocation' as const, statusListIndex: '77', statusListCredential: url };
    expect(await checkBitstringStatus(entry, v.list, { nowMs: NOW })).toEqual({ ok: true, status: 'valid' });
    expect(m.has(url)).toBe(true);
    // Signed by the other facet's key: refused (S3).
    const other = facetOf(issuer, 'es256-sd-jwt').document.facet;
    expect((await verifyStatusListJwt(r.body, { facet: { ...facet.document.facet, publicKeyJwk: other.publicKeyJwk } as never, kid: `${did}#${facet.document.facet.keyId}`, issuerDid: did, listUrl: url, nowMs: NOW })).ok).toBe(false);
  });

  it('signs the SD-JWT facet\'s Token Status List, which its own facet verifies', async () => {
    const { deps, issuer } = await setup();
    const facet = facetOf(issuer, 'es256-sd-jwt');
    const url = statusListUrl(HOME, facet.document.facet.keyId, 'token');
    const r = await serveIssuerStatus(deps, new URL(url).pathname);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe('application/statuslist+jwt');
    expect(await checkTokenStatus({ idx: 4242, uri: url }, r.body, { facet: facet.document.facet, nowSeconds: Math.floor(NOW / 1000) })).toMatchObject({ ok: true, status: 'valid' });
  });

  it('serves the cached list until it is due, then re-signs (daily: S2)', async () => {
    const { deps, issuer, keys, setNow } = await setup();
    const path = new URL(statusListUrl(HOME, facetOf(issuer, 'es256-vc-jose').document.facet.keyId, 'suspension')).pathname;
    const first = await serveIssuerStatus(deps, path);
    setNow(NOW + 23 * 3600 * 1000);
    expect((await serveIssuerStatus(deps, path)).body).toBe(first.body);
    expect(keys['es256-vc-jose'].signed).toHaveLength(1);
    setNow(NOW + 25 * 3600 * 1000);
    expect((await serveIssuerStatus(deps, path)).body).not.toBe(first.body);
    expect(keys['es256-vc-jose'].signed).toHaveLength(2);
  });

  it('refuses in words when the key vault cannot sign, and never signs with another key', async () => {
    const { deps, issuer } = await setup({ signerFor: async () => ({ unavailable: 'signing purpose ES256_STATUS_SHA256 is not known' }) });
    const path = new URL(statusListUrl(HOME, facetOf(issuer, 'es256-vc-jose').document.facet.keyId, 'revocation')).pathname;
    const r = await serveIssuerStatus(deps, path);
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body)).toEqual({ error: 'status_signer_unavailable', reason: 'signing purpose ES256_STATUS_SHA256 is not known' });
  });

  it('keeps serving a list still within its 48 hours while a due re-sign cannot be made, and not past them', async () => {
    let up = true;
    const { deps, issuer, setNow } = await setup();
    const signerFor = deps.signerFor;
    deps.signerFor = async (f) => (up ? signerFor(f) : { unavailable: 'key service down' });
    const path = new URL(statusListUrl(HOME, facetOf(issuer, 'es256-vc-jose').document.facet.keyId, 'revocation')).pathname;
    expect((await serveIssuerStatus(deps, path)).status).toBe(200);
    up = false;
    setNow(NOW + 30 * 3600 * 1000);
    expect((await serveIssuerStatus(deps, path)).status).toBe(200);
    setNow(NOW + 49 * 3600 * 1000);
    expect((await serveIssuerStatus(deps, path)).status).toBe(503);
  });

  it('answers 404 for a list the issuer does not publish', async () => {
    const { deps, issuer } = await setup();
    const vcJose = facetOf(issuer, 'es256-vc-jose').document.facet.keyId;
    for (const path of [
      `/status/${encodeURIComponent(vcJose)}/token/0`,                                  // a token list on the vc+jwt facet
      `/status/${encodeURIComponent(vcJose)}/revocation/1`,                             // a second list (none yet)
      `/status/${encodeURIComponent('issuer-key:vc-jose:other-connect-1')}/revocation/0`,
      '/status/../revocation/0',
    ]) expect((await serveIssuerStatus(deps, path)).status, path).toBe(404);
  });

  it('the hourly cron re-signs exactly the lists that are due', async () => {
    const { deps, setNow } = await setup();
    expect((await resignDueStatusLists(deps)).signed).toHaveLength(3);
    setNow(NOW + 3600 * 1000);
    expect((await resignDueStatusLists(deps)).signed).toHaveLength(0);
    setNow(NOW + 24 * 3600 * 1000);
    expect((await resignDueStatusLists(deps)).signed).toHaveLength(3);
  });
});

it('does not sign an all-valid replacement when a bound status source is missing', async () => {
  const { deps, issuer } = await setup();
  issuer.statusMode = 'vault';
  const key = issuer.facets[0]!.document.facet.keyId;
  const response = await serveIssuerStatus(deps, new URL(statusListUrl(HOME,key,'revocation')).pathname);
  expect(response.status).toBe(503);
  expect(JSON.parse(response.body).error).toBe('status_projection_unavailable');
});

it('uses only the issuer caller and gives custody the exact status input without a digest or evidence key', async () => {
  const { deps, keys, issuer } = await setup();
  const env = {
    ISSUER: JSON.stringify(issuer), BROKER_ISS: HOME, OPS: {} as D1Database,
    CHAIN_ID: String(issuer.chainId), RPC_URL: 'https://chain.invalid',
    AKCS_TOKEN: 'test-runtime', AKCS_BASE_URL: 'https://custody.invalid', AKCS_TENANT_ID: 'test-one',
  };
  const facet = facetOf(issuer, 'es256-vc-jose');
  const key = keys[facet.suite];
  const path = new URL(statusListUrl(HOME, facet.document.facet.keyId, 'revocation')).pathname;
  const caller = issuerPublishDeps({ ...env, AKCS_ISSUER_TOKEN: 'test-status' })!;
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-status');
    const data = { keyId: facet.akcsKeyId, keyVersion: 1, protectionLevel: 'CVM_DERIVED',
      publicKeyJwk: key.jwk };
    const prefix = env.AKCS_BASE_URL + '/v1/keys/' + facet.akcsKeyId;
    if (url === prefix + '/public-key') return Response.json(data);
    expect(url).toBe(prefix + '/sign');
    const payload = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
    expect(payload).toEqual({ signingPurpose: 'ES256_STATUS_SHA256', signingInput: expect.any(String) });
    sent.push(payload.signingInput);
    const signature = await key.signer.sign(new TextEncoder().encode(payload.signingInput));
    return Response.json({ ...data, signature: '0x' + Buffer.from(signature).toString('hex'), signatureEncoding: 'RS_64' });
  });
  try {
    const unbound = issuerPublishDeps(env)!;
    expect(await unbound.signerFor(facet)).toHaveProperty('unavailable');
    const response = await serveIssuerStatus({ ...deps, signerFor: caller.signerFor }, path);
    expect(response.status, response.body.slice(0, 180)).toBe(200);
    expect(sent).toEqual([response.body.split('.').slice(0, 2).join('.')]);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('vault-backed status set', () => {
  async function configured() {
    const ctx = await setup();
    ctx.issuer.statusMode = 'vault';
    const facet = facetOf(ctx.issuer, 'es256-vc-jose').document.facet;
    const token = facetOf(ctx.issuer, 'es256-sd-jwt').document.facet;
    const head = { issuer:'eip155:34348:'+AGENT, sequence:1, count:1,
      inventoryDigest:'0x'+'1'.repeat(64),freshUntilMs:NOW+30000 };
    const slots: Array<{list:string; index:number; status:'valid'|'suspended'|'revoked'}> = [
      { list:facet.keyId,index:77,status:'suspended' },{ list:token.keyId,index:4242,status:'suspended' },
    ];
    const source = { current:async()=>head,restore:async()=>slots };
    ctx.deps.statusSource = { current:source.current };
    // Stand-in for the restricted revision authority. The Studio interop run
    // uses the real Core signature and an independent public reader.
    const issued = new Map<string,string>();
    const custody: RevisionCustody = {
      authorize:async observed=>observed.sequence === head.sequence,
      async issueRevision(input) {
        const token = 'test-revision-' + issued.size;
        issued.set(token,JSON.stringify(input));
        return token;
      },
      async verifyRevision(token,input) { return issued.get(token) === JSON.stringify(input); },
    };
    ctx.deps.statusRevision = createStatusPublisher(ctx.deps,source,custody);
    const read = (purpose: 'revocation'|'suspension'|'token') =>
      serveIssuerStatus(ctx.deps,new URL(statusListUrl(HOME,purpose === 'token' ? token.keyId : facet.keyId,purpose)).pathname);
    return { ...ctx,head,slots,facet,token,read,custody };
  }
  it('signs all three lists for a verified Core genesis and refuses a later empty inventory',async()=>{
    const {head,slots,read,deps}=await configured();
    slots.length=0;
    head.count=0;
    const empty=()=>credentialDigestOf({type:'CredentialStatusInventoryV1',issuer:head.issuer,sequence:head.sequence,entries:[]});
    expect((await read('token')).status).toBe(503);
    head.inventoryDigest=empty();
    for(const p of ['token','revocation','suspension'] as const) expect((await read(p)).status).toBe(200);
    expect((await serveIssuerStatus(deps,'/status/revision')).status).toBe(200);
    head.sequence++;
    head.inventoryDigest=empty();
    expect((await read('token')).status).toBe(503);
  });
  it('serves a public revision bound to the committed list set without exposing the private head', async () => {
    const { deps,head,read,m } = await configured();
    const revision = () => serveIssuerStatus(deps,'/status/revision');
    const response = await revision();
    expect(response).toMatchObject({status:200,cacheSeconds:0,contentType:'application/ap-status-revision+jwt'});
    expect(response.body).not.toContain(head.inventoryDigest);
    expect((await read('token')).status).toBe(200);
    expect((await revision()).body).toBe(response.body);
    head.sequence++;
    expect((await revision()).body).not.toBe(response.body);
    expect(m.size).toBe(1);
    deps.statusRevision!.verifyRevision = async()=>false;
    expect((await read('suspension')).status).toBe(503);
    expect((await revision()).status).toBe(503);
    deps.statusRevision = undefined;
    expect((await read('token')).status).toBe(503);
    expect((await revision()).status).toBe(503);
    const bootstrap = await setup();
    expect((await serveIssuerStatus(bootstrap.deps,'/status/revision')).status).toBe(404);
  });
  it('admits no caller-supplied list bytes and checks the publication grant before each signature', async () => {
    const {deps,custody,read,m} = await configured();
    const issue = vi.spyOn(custody,'issueRevision');
    const sign = vi.spyOn(deps,'signerFor');
    await expect(Reflect.apply(deps.statusRevision!.publish,undefined,[{lists:{}}])).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
    let checks = 0;
    custody.authorize = async()=> ++checks <= 2;
    expect((await read('token')).status).toBe(503);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(issue).not.toHaveBeenCalled();
    expect(m.size).toBe(0);
  });
  it('checks facet withdrawal and the original deadline after a slow verification on a warm cache', async () => {
    for (const reason of ['withdrawn','expired','deadline']) {
      const {deps,read,setNow,head} = await configured();
      expect((await read('token')).status).toBe(200);
      const verify = deps.statusRevision!.verifyRevision;
      deps.statusRevision!.verifyRevision = async (...args) => {
        if (reason === 'withdrawn') deps.liveness = async()=>[];
        else {
          const at = NOW + (reason === 'deadline' ? 30_000 : 48*3600_000);
          setNow(at);
          head.freshUntilMs = at + 60_000;
        }
        return verify(...args);
      };
      expect((await read('token')).status).toBe(503);
    }
  });
  it('checks every list signature before asking for a revision', async () => {
    for (const suite of ['es256-vc-jose','es256-sd-jwt']) {
      const {deps,custody,read,m} = await configured();
      const issue = vi.spyOn(custody,'issueRevision');
      const original = deps.signerFor;
      const other = await localKey();
      deps.signerFor = async facet=>facet.suite===suite ? {signer:other.signer} : original(facet);
      expect((await read('token')).status).toBe(503);
      expect(issue).not.toHaveBeenCalled();
      expect(m.size).toBe(0);
    }
  });
  it('never commits a failed revision or one signed across a change in finality', async () => {
    const {m,head,read,custody:authority} = await configured();
    const issue = authority.issueRevision;
    authority.issueRevision = async()=>{ throw Error('private signing diagnostics'); };
    expect(await read('token')).toMatchObject({status:503,body:'{"error":"status_projection_unavailable"}'});
    authority.issueRevision = async()=> 'wrong';
    expect((await read('token')).status).toBe(503);
    authority.issueRevision = async input=>{ head.sequence++; return issue(input); };
    expect((await read('revocation')).status).toBe(503);
    expect(m.size).toBe(0);
  });
  it('publishes three lists together, recovers after a cache wipe and follows a changed head immediately', async () => {
    const { read,token,facet,head,slots,m,deps } = await configured();
    const check = async (status: 'valid'|'suspended'|'revoked') => {
      const list = await read('token');
      expect(list.status).toBe(200);
      expect(list.cacheSeconds).toBe(0);
      const uri = statusListUrl(HOME,token.keyId,'token');
      expect(await checkTokenStatus({idx:4242,uri},list.body,{facet:token,nowSeconds:NOW/1000})).toMatchObject({ok:true,status});
      for (const purpose of ['revocation','suspension'] as const) {
        const url = statusListUrl(HOME,facet.keyId,purpose);
        const did = 'did:web:test-one-home.vercel.app:a:'+AGENT;
        const result = await verifyStatusListJwt((await read(purpose)).body,{facet:facet as never,
          kid:did+'#'+facet.keyId,issuerDid:did,listUrl:url,nowMs:NOW});
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const entry = { id:url+'#77',type:'BitstringStatusListEntry' as const,statusPurpose:purpose,statusListIndex:'77',statusListCredential:url };
        const expected = purpose === 'revocation' ? 'revoked' : 'suspended';
        expect(await checkBitstringStatus(entry,result.list,{nowMs:NOW})).toEqual({ok:true,status:status===expected ? status : 'valid'});
      }
    };
    expect((await resignDueStatusLists(deps)).signed).toHaveLength(3);
    expect(m.size).toBe(1);
    await check('suspended');
    m.clear();
    await check('suspended');
    for (const state of ['valid','revoked'] as const) {
      head.sequence++;
      head.inventoryDigest = '0x'+String(head.sequence).repeat(64);
      slots.forEach(s=>{ s.status = state; });
      await check(state);
    }
    head.sequence--;
    expect((await read('token')).status).toBe(503);
  });
  it('a cache hit never excuses a stale, missing or conflicting head or a withdrawn facet', async () => {
    const { read,head,deps } = await configured();
    expect((await read('token')).status).toBe(200);
    head.freshUntilMs = NOW;
    expect((await read('token')).status).toBe(503);
    head.freshUntilMs = NOW+1;
    head.inventoryDigest = '0x'+'7'.repeat(64);
    expect((await read('token')).status).toBe(503);
    head.inventoryDigest = '0x'+'1'.repeat(64);
    deps.liveness = async()=>[];
    expect((await read('token')).status).toBe(503);
    deps.statusSource = undefined;
    expect((await read('token')).status).toBe(503);
  });
  it('never publishes part of a failed set, including after the last signature fails', async () => {
    const { read,head,slots,m,deps } = await configured();
    await read('revocation');
    const before = [...m.values()];
    head.sequence++;
    deps.signerFor = async () => ({ unavailable:'private diagnostic' });
    const response = await read('token');
    expect(response.status).toBe(503);
    expect(response.body).not.toContain('private');
    const failLast = await configured();
    const original = failLast.deps.signerFor;
    failLast.deps.signerFor = f => f.suite === 'es256-sd-jwt' ? Promise.resolve({unavailable:'last'}) : original(f);
    expect((await failLast.read('revocation')).status).toBe(503);
    expect(failLast.m.size).toBe(0);
    slots.pop();
    expect((await read('token')).status).toBe(503);
    expect([...m.values()]).toEqual(before);
  });
  it('refuses downgrade to bootstrapping after a vault publication', async () => {
    const { read,deps,issuer } = await configured();
    expect((await read('token')).status).toBe(200);
    issuer.statusMode = 'bootstrap';
    deps.statusSource = undefined;
    expect((await read('revocation')).status).toBe(503);
    expect((await resignDueStatusLists(deps)).unavailable[0]?.reason).toBe('status_mode_rollback');
  });
  it('rebuilds changed cache bytes and refuses an incomplete projection even with a valid signer', async () => {
    const { read,m,slots,head } = await configured();
    expect((await read('token')).status).toBe(200);
    const [url,cache] = [...m.entries()][0]!;
    const corrupt = JSON.parse(cache.body);
    for (const key of Object.keys(corrupt.lists)) corrupt.lists[key] = 'corrupt';
    m.set(url,{ ...cache,body:JSON.stringify(corrupt) });
    const restored = await read('token');
    expect(restored.status).toBe(200);
    expect(restored.body).not.toBe('corrupt');
    head.sequence++;
    slots.pop();
    expect((await read('token')).status).toBe(503);
  });
  it('fails before cache commit if the verified revision advances during signing', async () => {
    const { read,head,m,deps } = await configured();
    const original = deps.signerFor;
    deps.signerFor = async f => { head.sequence++; return original(f); };
    expect((await read('token')).status).toBe(503);
    expect(m.size).toBe(0);
  });
});

it('binds the private publication service exclusively for vault mode and refuses a bootstrap caller on that binding',async()=>{
  const {issuer}=await setup();
  const binding={
    current:async()=>null,
    publish:async()=>{throw Error('unconfigured');},
    verifyRevision:async()=>false,
  };
  const env={BROKER_ISS:HOME,OPS:{} as D1Database,CHAIN_ID:String(issuer.chainId),RPC_URL:'https://chain.invalid',
    ISSUER_PUBLICATION:binding,ISSUER:JSON.stringify(issuer)};
  expect(()=>issuerPublishDeps(env)).toThrow('conflicting_publication_bindings');
  issuer.statusMode='vault';
  env.ISSUER=JSON.stringify(issuer);
  expect(()=>issuerPublishDeps({...env,AKCS_ISSUER_TOKEN:'bootstrap'})).toThrow('conflicting_publication_bindings');
  expect(()=>issuerPublishDeps({...env,ISSUER_STATUS_VAULT:binding})).toThrow('conflicting_publication_bindings');
  expect(()=>issuerPublishDeps(env)).toThrow('publication_pin_required');
  const {x,y}= (await localKey()).jwk;
  const revision={keyId:'issuer-publication:test-one-connect-1',akcsKeyId:crypto.randomUUID(),publicKeyJwk:{kty:'EC',crv:'P-256',x,y}};
  const pins={service:'test-one-issuer-publication',installation:'0x'+'a'.repeat(64),revision};
  const installed=issuerPublishDeps({...env,ISSUER_PUBLICATION_PINS:JSON.stringify(pins)})!;
  expect(installed.statusRevision).not.toBe(binding);
  expect(()=>issuerPublishDeps({...env,ISSUER_PUBLICATION_PINS:JSON.stringify({...pins,service:'another-estate'})})).toThrow('invalid_publication_pin');
  expect(installed.statusSource).toBe(binding);
  expect(await installed.signerFor(issuer.facets[0]!)).toHaveProperty('unavailable');
  expect((await serveIssuerStatus(installed,'/status/revision')).status).toBe(503);
});


it('requires the pinned Core revision and live publisher approval, including a blank genesis projection',async()=>{
  const {issuer,deps}=await setup();
  issuer.statusMode='vault';
  const signer=LocalEs256Signer.generate();
  const {x,y}=signer.publicJwk();
  const keyId='issuer-publication:test-one-connect-1';
  const revision={keyId,akcsKeyId:crypto.randomUUID(),publicKeyJwk:{kty:'EC',crv:'P-256',x,y}};
  const head=credentialStatusHead('eip155:34348:'+AGENT,1,[]);
  const source={current:async()=>({...head,freshUntilMs:NOW+30000}),restore:async()=>[]};
  const verifyRevision=vi.fn(async()=>true);
  const publication=createStatusPublisher(deps,source,{authorize:async()=>true,
    issueRevision:input=>issueStatusRevision({...input,keyId,signer:{alg:'ES256',sign:message=>signer.sign(message)}}),
    verifyRevision});
  const env={BROKER_ISS:HOME,OPS:{} as D1Database,CHAIN_ID:'34348',RPC_URL:'https://chain.invalid',
    ISSUER:JSON.stringify(issuer),ISSUER_PUBLICATION:{...publication,current:source.current},
    ISSUER_PUBLICATION_PINS:JSON.stringify({service:'test-one-issuer-publication',installation:'0x'+'a'.repeat(64),revision})};
  const clock=vi.spyOn(Date,'now').mockReturnValue(NOW);
  try {
    deps.statusSource=source;
    deps.statusRevision=issuerPublishDeps(env)!.statusRevision;
    const read=()=>serveIssuerStatus(deps,'/status/revision');
    expect((await read()).status).toBe(200);
    verifyRevision.mockResolvedValueOnce(false);
    expect((await read()).status).toBe(503);
    const other=LocalEs256Signer.generate().publicJwk();
    revision.publicKeyJwk={kty:'EC',crv:'P-256',x:other.x,y:other.y};
    deps.statusRevision=issuerPublishDeps({...env,ISSUER_PUBLICATION_PINS:JSON.stringify({
      service:'test-one-issuer-publication',installation:'0x'+'a'.repeat(64),revision})})!.statusRevision;
    expect((await read()).status).toBe(503);
  } finally {clock.mockRestore();}
});
