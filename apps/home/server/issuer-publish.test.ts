// Spec 461 §3.3 / §5 — the Home answers for its estate's issuer at its own host: the DID document at /a/<address>/did.json
// and the status lists at /status/…, passed through from the runtime exactly as signed.
import { describe, expect, it } from 'vitest';
import { onIssuerDidGet, onIssuerStatusGet } from './issuer-publish';

const AGENT = '0x964d26fB9bB5abAc4350FDD138a47DCdf2Ee657F';
const env = { A2A_CUSTODY_URL: 'https://test-one-runtime.example.workers.dev/' };
function runtime(answer: { status?: number; body?: string; type?: string; cache?: string } = {}) {
  const asked: string[] = [];
  const fetchFn = async (url: string) => {
    asked.push(url);
    return new Response(answer.body ?? '{"id":"did:web:x"}', { status: answer.status ?? 200, headers: { 'content-type': answer.type ?? 'application/did+json', ...(answer.cache ? { 'cache-control': answer.cache } : {}) } });
  };
  return { asked, fetchFn };
}
const KEY = 'issuer-key:vc-jose:test-one-connect-1';

describe('GET /a/<address>/did.json', () => {
  it('asks the runtime for the issuer\'s document (lowercased address) and passes it through unchanged', async () => {
    const rt = runtime({ body: '{"id":"did:web:test-one-home.vercel.app:a:0x96"}', cache: 'public, max-age=300' });
    const r = await onIssuerDidGet({ env, address: AGENT }, rt.fetchFn);
    expect(rt.asked).toEqual([`https://test-one-runtime.example.workers.dev/issuer/did/${AGENT.toLowerCase()}`]);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/did+json');
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(await r.text()).toBe('{"id":"did:web:test-one-home.vercel.app:a:0x96"}');
  });
  it('refuses what is not an address without asking anyone', async () => {
    const rt = runtime();
    expect((await onIssuerDidGet({ env, address: 'did.json' }, rt.fetchFn)).status).toBe(404);
    expect((await onIssuerDidGet({ env, address: `${AGENT}00` }, rt.fetchFn)).status).toBe(404);
    expect(rt.asked).toEqual([]);
  });
  it('keeps the runtime\'s refusal (404, 503) and never caches it', async () => {
    const rt = runtime({ status: 503, body: '{"error":"chain_unavailable"}', type: 'application/json', cache: 'public, max-age=300' });
    const r = await onIssuerDidGet({ env, address: AGENT }, rt.fetchFn);
    expect(r.status).toBe(503);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ error: 'chain_unavailable' });
  });
  it('says so when the Home has no runtime, or the runtime does not answer', async () => {
    expect((await onIssuerDidGet({ env: {}, address: AGENT }, runtime().fetchFn)).status).toBe(503);
    const r = await onIssuerDidGet({ env, address: AGENT }, async () => { throw new Error('connect ECONNREFUSED'); });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: 'issuer_unavailable' });
  });
});

describe('GET /status/<facetKeyId>/<purpose>/<n>', () => {
  it('asks the runtime for that list, decoded or not, and passes the signed list through', async () => {
    for (const seg of [KEY, encodeURIComponent(KEY)]) {
      const rt = runtime({ body: 'eyJhbGciOiJFUzI1NiJ9.e30.sig', type: 'application/vc+jwt', cache: 'public, max-age=3600' });
      const r = await onIssuerStatusGet({ env, segments: [seg, 'revocation', '0'] }, rt.fetchFn);
      expect(rt.asked).toEqual([`https://test-one-runtime.example.workers.dev/issuer/status/${encodeURIComponent(KEY)}/revocation/0`]);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/vc+jwt');
      expect(await r.text()).toBe('eyJhbGciOiJFUzI1NiJ9.e30.sig');
    }
  });
  it('relays only the exact signed revision path and prevents a stale intermediate copy',async()=>{
    const rt=runtime({body:'revision',type:'application/ap-status-revision+jwt',cache:'public, max-age=300'});
    const r=await onIssuerStatusGet({env,segments:['revision']},rt.fetchFn);
    expect(await r.text()).toBe('revision');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-type')).toBe('application/ap-status-revision+jwt');
    for(const segments of [['revision','0'],['%72evision'],['..','revision']])
      expect((await onIssuerStatusGet({env,segments},rt.fetchFn)).status).toBe(404);
    expect(rt.asked).toEqual(['https://test-one-runtime.example.workers.dev/issuer/status/revision']);
  });
  it('refuses any other path without asking the runtime', async () => {
    const rt = runtime();
    for (const segments of [[KEY, 'revocation'], [KEY, 'other', '0'], ['not-a-key', 'revocation', '0'], [KEY, 'revocation', '-1'], ['..', 'revocation', '0'], ['%E0%A4%A', 'token', '0'], [KEY, 'token', '0', 'x']]) {
      expect((await onIssuerStatusGet({ env, segments }, rt.fetchFn)).status, segments.join('/')).toBe(404);
    }
    expect(rt.asked).toEqual([]);
  });
});

it('refuses redirects before relaying the issuer document', async () => {
  const r = await onIssuerDidGet({ env, address: AGENT }, async (_url, options) => {
    expect(options?.redirect).toBe('manual');
    return Response.redirect('https://unrelated.example', 302);
  });
  expect(r.status).toBe(502);
  expect(r.headers.has('location')).toBe(false);
});
