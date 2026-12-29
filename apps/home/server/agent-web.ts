// A PERSON'S AGENT AT ITS OWN HOST (Ring 0 spec 469 §4): https://<label>.<zone>/.well-known/did.json, its A2A card, and
// /api/a2a. The Home is what answers at that host, so it passes exactly these three on (next.config.mjs):
//
//   did.json · agent-card.json → the runtime's public /agent-web/<host>/…, answered only for a person who published
//   /api/a2a                   → the edge's /api/a2a/<name>, the one door to the runtime; admission happens there as ever
//
// The host is the one this request was made to (its URL, which the platform sets), never a header: `X-Forwarded-Host`
// and `X-Agent-Subdomain` are whatever the caller typed. The name comes from the runtime's record for that host.
export interface AgentWebEnv { AGENT_WEB_ZONE?: string; A2A_CUSTODY_URL?: string; DEMO_EDGE_URL?: string }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const MAX_BODY = 1024 * 1024; // the edge's own limit for this route
/** What an A2A caller says about its message and its own authority. No cookie of this Home's, no routing header. */
const PASSED = ['content-type', 'accept', 'authorization', 'a2a-version', 'a2a-extensions', 'x-a2a-extensions', 'signature', 'signature-input', 'content-digest', 'traceparent', 'tracestate'];

const say = (status: number, error: string, headers: Record<string, string> = {}) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...headers } });
/** One answer for a host nobody has, one nobody published, and one whose name moved. */
const none = () => say(404, 'not_found');
const base = (url: string | undefined) => url?.trim().replace(/\/$/, '') || null;

function personalHost(request: Request, env: AgentWebEnv): string | null {
  const zone = env.AGENT_WEB_ZONE?.trim(), host = new URL(request.url).hostname.toLowerCase();
  // `www` is the Home itself wherever the zone is the Home's own domain, never a person.
  return zone && host !== 'www.' + zone && host.endsWith('.' + zone) && /^[a-z0-9-]+$/.test(host.slice(0, -zone.length - 1)) ? host : null;
}
async function ask(env: AgentWebEnv, host: string, document: string, fetchFn: Fetch): Promise<Response> {
  const runtime = base(env.A2A_CUSTODY_URL);
  if (!runtime) return say(503, 'unavailable');
  const r = await fetchFn(`${runtime}/agent-web/${host}/${document}`, { redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  return r?.status === 404 ? none() : r?.status === 200 ? r : say(503, 'unavailable');
}

export async function onAgentWebDocument(request: Request, document: string, env: AgentWebEnv, fetchFn: Fetch = fetch): Promise<Response> {
  const host = personalHost(request, env);
  if (!host || (document !== 'did.json' && document !== 'agent-card.json')) return none();
  const r = await ask(env, host, document, fetchFn);
  if (r.status !== 200) return r;
  return new Response(await r.text(), { status: 200, headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*',
    'content-type': r.headers.get('content-type') ?? 'application/json', ...(r.headers.get('etag') ? { etag: r.headers.get('etag')! } : {}) } });
}

export async function onAgentWebA2a(request: Request, env: AgentWebEnv, fetchFn: Fetch = fetch): Promise<Response> {
  const host = personalHost(request, env);
  if (!host) return none();
  const at = await ask(env, host, 'route', fetchFn);
  if (at.status !== 200) return at;
  const { name } = await at.json() as { name: string };
  if (request.method !== 'POST') return say(405, 'method_not_allowed', { allow: 'POST' });
  const edge = base(env.DEMO_EDGE_URL);
  if (!edge) return say(503, 'unavailable');
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY) return say(413, 'too_large');
  const headers = new Headers();
  for (const h of PASSED) { const v = request.headers.get(h); if (v !== null) headers.set(h, v); }
  const r = await fetchFn(`${edge}/api/a2a/${encodeURIComponent(name)}`, { method: 'POST', redirect: 'manual', headers, body, signal: request.signal }).catch(() => null);
  if (!r || r.status >= 300 && r.status < 400) return say(502, 'unavailable');
  const out = new Headers({ 'cache-control': 'no-store' });
  for (const h of ['content-type', 'www-authenticate', 'a2a-version', 'a2a-extensions', 'retry-after']) { const v = r.headers.get(h); if (v !== null) out.set(h, v); }
  return new Response(r.body, { status: r.status, headers: out });
}

/** Read where the platform puts them: the zone is a build input, the two addresses are this Home's settings. */
export const agentWebEnv = (): AgentWebEnv => ({ AGENT_WEB_ZONE: process.env.NEXT_PUBLIC_AGENT_WEB_ZONE, A2A_CUSTODY_URL: process.env.A2A_CUSTODY_URL, DEMO_EDGE_URL: process.env.DEMO_EDGE_URL });
