// THE ESTATE'S ISSUER AT ITS HOME'S HOST — spec 461 §3.3 and §5 (O1: the issuer's did:web lives on the estate Home's
// host, with a path per agent).
//
//   GET /a/<address>/did.json                      → the runtime's /issuer/did/<address>
//   GET /status/<facetKeyId>/<purpose>/<n>         → the runtime's /issuer/status/<facetKeyId>/<purpose>/<n>
//
// The runtime generates the document from the chain and signs the lists through the key vault
// (apps/agent-runtime/src/issuer-publish.ts); the Home is where a stranger's stock did:web resolver and status-list
// reader find them, because the DID names this host. It passes the answer through as it came — status, media type,
// cache lifetime — and adds nothing: a document or list the Home rewrote would no longer be the one the chain and the
// facet's signature vouch for. Public, credential-less GETs (ADR-0040 carve-out); no session, no cookie.
import { parseStatusPath } from '@ap-home/shared/estate-issuer-names';

export interface IssuerPublishHomeEnv { A2A_CUSTODY_URL?: string }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const notFound = () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });

async function relay(env: IssuerPublishHomeEnv, path: string, fetchFn: Fetch): Promise<Response> {
  const runtime = env.A2A_CUSTODY_URL?.trim().replace(/\/$/, '');
  if (!runtime) return new Response(JSON.stringify({ error: 'issuer_unavailable', reason: 'this Home has no runtime to ask (A2A_CUSTODY_URL)' }), { status: 503, headers: { 'content-type': 'application/json' } });
  let r: Response;
  try {
    r = await fetchFn(`${runtime}${path}`, { redirect: 'manual', headers: { accept: '*/*' }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'issuer_unavailable', reason: e instanceof Error ? e.message.slice(0, 160) : 'the runtime did not answer' }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  if (r.status >= 300 && r.status < 400 || r.redirected) {
    return Response.json({ error: 'issuer_redirect_refused' }, { status: 502, headers: { 'cache-control': 'no-store' } });
  }
  const headers = new Headers({ 'content-type': r.headers.get('content-type') ?? 'application/json', 'access-control-allow-origin': '*' });
  const cache = path === '/issuer/status/revision' ? 'no-store' : r.headers.get('cache-control');
  headers.set('cache-control', r.ok && cache ? cache : 'no-store');
  return new Response(await r.text(), { status: r.status, headers });
}

/** GET /a/<address>/did.json */
export async function onIssuerDidGet({ env, address }: { env: IssuerPublishHomeEnv; address: string }, fetchFn: Fetch = fetch): Promise<Response> {
  if (!ADDRESS.test(address)) return notFound();
  return relay(env, `/issuer/did/${address.toLowerCase()}`, fetchFn);
}

/** GET /status/<facetKeyId>/<purpose>/<n> — `segments` are the path's parts after /status, as the router decoded them. */
export async function onIssuerStatusGet({ env, segments }: { env: IssuerPublishHomeEnv; segments: string[] }, fetchFn: Fetch = fetch): Promise<Response> {
  if (segments.length === 1 && segments[0] === 'revision') return relay(env, '/issuer/status/revision', fetchFn);
  // A router may hand the segments decoded or not (`issuer-key%3Avc-jose…`); a key id never holds a `%`, so one decode
  // is exact, and anything that does not decode is not a list.
  const once = (s: string) => { try { return decodeURIComponent(s); } catch { return null; } };
  const parts = segments.map(once);
  if (parts.some((s) => s === null)) return notFound();
  const path = `/status/${(parts as string[]).map((s) => encodeURIComponent(s)).join('/')}`;
  const p = parseStatusPath(path);
  if (!p) return notFound();
  return relay(env, `/issuer/status/${encodeURIComponent(p.keyId)}/${p.purpose}/${p.n}`, fetchFn);
}
