// A PERSON'S PUBLIC PAGE at the front door of their own host: https://<label>.<domain>/ (src/lib/agent-web-rewrites.mjs).
//
// The Home holds none of it. The person keeps the page in ONE registered app (the build names it), which stores it in
// the person's own vault and publishes a projection at `<that app's a2aBase>/public/me-<label>`. The Home does two
// things: it asks the chain who holds `<label>`, and it shows the projection only when the projection says it is that
// same account's. So a page appears at a name only for the account that holds the name, and an app that published
// under somebody else's label shows nothing.
//
// Everything in the projection is untrusted text. It is escaped into static HTML with no script at all, under a policy
// that would refuse one anyway; only `https:` addresses are linked or shown, and every field is cut to a length.
import { AgentNamingClient } from '../src/lib/rooted-naming';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../src/lib/chain';
import { CONNECT_DOMAIN, candidateNamesForLabel } from '../src/lib/domain';
import { whitelabel } from '../src/whitelabel/config';

export interface PersonPageEnv { DOMAIN?: string; CLIENT?: string; A2A_BASE?: string; RPC_URL?: string }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Resolve = (label: string) => Promise<string | null>;

export const PERSON_PAGE_CSP = "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const MAX_PROJECTION = 64 * 1024;
const MAX_TEAMS = 12;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"'`]/g, (c) => '&#' + c.charCodeAt(0) + ';');
}
/** Untrusted text, or '' — a string, without control characters, trimmed and cut. Line breaks survive only where asked. */
function text(v: unknown, max: number, lines = false): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const clean = (lines ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '') : v.replace(/[\u0000-\u001f\u007f]/g, ' ')).trim();
  return [...clean].slice(0, max).join('').trim();
}
/** An `https:` address and nothing else: no other scheme, no credentials in it, at most 2048 long. */
export function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2048 || !/^https:\/\//i.test(v.trim())) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.href : null;
  } catch { return null; }
}

/** The label a request's host names, or null: a one-label host of the Home's domain, never `www`, never the apex. */
export function personPageLabel(request: Request, domain: string | undefined): string | null {
  const zone = domain?.trim().toLowerCase(), host = new URL(request.url).hostname.toLowerCase();
  if (!zone || host === 'www.' + zone || !host.endsWith('.' + zone)) return null;
  const label = host.slice(0, -zone.length - 1);
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ? label : null;
}

const STYLE = 'body{margin:0;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1c2430;background:#f7f5f1}' +
  'main{max-width:40rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}h1{font-size:2rem;line-height:1.2;margin:.5rem 0 .25rem;overflow-wrap:anywhere}' +
  'h2{font-size:1.2rem;margin:2rem 0 .5rem}p{margin:.6rem 0;overflow-wrap:anywhere}.lead{font-size:1.15rem;color:#3d4a5c;margin-top:0}' +
  'img{display:block;width:100%;max-width:26rem;height:auto;border-radius:12px;margin:1.25rem 0;background:#e3dfd6}' +
  'a{color:#0b4f8a}a:focus-visible{outline:3px solid #0b4f8a;outline-offset:2px}' +
  '.give{display:inline-block;margin-top:.5rem;padding:.8rem 1.4rem;border-radius:8px;background:#0b4f8a;color:#fff;font-weight:600;text-decoration:none}' +
  '.note{font-size:.9rem;color:#4a5566}ul{padding-left:1.2rem}li{margin:.3rem 0}footer{margin-top:3rem;padding-top:1rem;border-top:1px solid #d5d0c5;font-size:.9rem;color:#4a5566}';

const page = (title: string, body: string, index: boolean) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `${index ? '' : '<meta name="robots" content="noindex">'}<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

const paragraphs = (s: string) => s.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');

/** The one answer for a host nobody holds, a person with no page, a page that is another account's, and an app that is down. */
export function noPersonPage(): { status: 404; html: string } {
  return { status: 404, html: page('No page here yet', '<h1>No page here yet</h1><p>Nobody has published a page at this address. If it is yours, it appears here once you publish it.</p>', false) };
}

/**
 * The page for `label`, whose name the chain says `holder` holds — or the 404, when the projection is not an object or
 * does not say it is that account's. Pure: the same projection always gives the same page.
 */
export function renderPersonPage(projection: unknown, holder: string, label: string): { status: 200 | 404; html: string } {
  if (!projection || typeof projection !== 'object' || Array.isArray(projection)) return noPersonPage();
  const p = projection as Record<string, unknown>;
  if (typeof p.person !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(holder) || p.person.toLowerCase() !== holder.toLowerCase()) return noPersonPage();

  const name = text(p.shown_name, 80) || label;
  const headline = text(p.headline, 160), why = text(p.why_i_ride, 2000, true), story = text(p.story, 8000, true), goal = text(p.goal, 300);
  const photo = httpsUrl(p.photo), give = httpsUrl(p.give_link);
  const teams = (Array.isArray(p.teams) ? p.teams.slice(0, MAX_TEAMS) : []).flatMap((t) => {
    const team = t && typeof t === 'object' ? (t as Record<string, unknown>) : {};
    const teamName = text(team.name, 80), site = httpsUrl(team.site);
    return teamName ? [{ name: teamName, site }] : [];
  });
  const siteOf = p.site && typeof p.site === 'object' ? (p.site as Record<string, unknown>) : {};
  const siteName = text(siteOf.name, 80), siteUrl = httpsUrl(siteOf.url);
  const updated = typeof p.updated_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.updated_at) ? p.updated_at.slice(0, 10) : '';

  const link = (href: string, label_: string, cls = '') => `<a${cls ? ` class="${cls}"` : ''} href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(label_)}</a>`;
  const body =
    `<header><h1>${escapeHtml(name)}</h1>${headline ? `<p class="lead">${escapeHtml(headline)}</p>` : ''}</header>` +
    (photo ? `<img src="${escapeHtml(photo)}" alt="Photo of ${escapeHtml(name)}" referrerpolicy="no-referrer">` : '') +
    (why ? `<section><h2>Why I ride</h2>${paragraphs(why)}</section>` : '') +
    (story ? `<section><h2>My story</h2>${paragraphs(story)}</section>` : '') +
    (goal ? `<section><h2>My goal</h2><p>${escapeHtml(goal)}</p></section>` : '') +
    (give ? `<section><h2>Give</h2><p>${link(give, 'Give on the official page', 'give')}</p><p class="note">Opens the official giving page at ${escapeHtml(new URL(give).hostname)}. Gifts are made there, never on this page.</p></section>` : '') +
    (teams.length ? `<section><h2>${teams.length === 1 ? 'My team' : 'My teams'}</h2><ul>${teams.map((t) => `<li>${t.site ? link(t.site, t.name) : escapeHtml(t.name)}</li>`).join('')}</ul></section>` : '') +
    `<footer>${siteName ? `<p>Maintained on ${siteUrl ? link(siteUrl, siteName) : escapeHtml(siteName)}</p>` : ''}${updated ? `<p>Updated ${escapeHtml(updated)}</p>` : ''}</footer>`;
  return { status: 200, html: page(headline ? `${name} — ${headline}` : name, body, true) };
}

const answer = ({ status, html }: { status: number; html: string }, cache = 'public, max-age=60') => new Response(html, { status, headers: {
  'content-type': 'text/html; charset=utf-8', 'content-security-policy': PERSON_PAGE_CSP, 'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer', 'cache-control': cache } });

export async function onPersonPage(request: Request, env: PersonPageEnv, resolve: Resolve, fetchFn: Fetch = fetch): Promise<Response> {
  const label = personPageLabel(request, env.DOMAIN), base = env.A2A_BASE?.trim().replace(/\/+$/, '');
  // No build input, an app that is not registered, or a host that is not a person's: there is no such page.
  if (!env.CLIENT || !base || !/^https:\/\//.test(base) || !label) return answer(noPersonPage(), 'no-store');
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  const holder = await resolve(label).catch(() => null);
  if (!holder) return answer(noPersonPage());
  // The app's public projection: no cookie, no credential, no redirect followed, five seconds, a bounded body.
  const r = await fetchFn(`${base}/public/me-${label}`, { method: 'GET', redirect: 'error', credentials: 'omit', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!r || r.status !== 200) return answer(noPersonPage());
  const raw = await r.text().catch(() => '');
  if (!raw || raw.length > MAX_PROJECTION) return answer(noPersonPage());
  let projection: unknown;
  try { projection = JSON.parse(raw); } catch { return answer(noPersonPage()); }
  const out = answer(renderPersonPage(projection, holder, label));
  return request.method === 'HEAD' ? new Response(null, { status: out.status, headers: out.headers }) : out;
}

/** Who holds `<label>` on chain: the same lookup `/connect/name-info` makes, over the roots a bare host may name. */
export const resolvePersonLabel = (rpcUrl: string | undefined): Resolve => async (label) => {
  const naming = new AgentNamingClient({ rpcUrl: rpcUrl || DEFAULT_RPC_URL, chainId: CHAIN_ID, registry: CONTRACTS.agentNameRegistry, universalResolver: CONTRACTS.agentNameUniversalResolver });
  for (const name of candidateNamesForLabel(label)) { const agent = await naming.resolveName(name); if (agent) return agent; }
  return null;
};

/** Read where the platform puts them: the client is a build input; its address is the registry's, never a request's. */
export const personPageEnv = (): PersonPageEnv => {
  const CLIENT = process.env.NEXT_PUBLIC_PERSON_PAGES_CLIENT?.trim() || undefined;
  return { DOMAIN: CONNECT_DOMAIN, CLIENT, RPC_URL: process.env.RPC_URL,
    A2A_BASE: CLIENT ? whitelabel.relyingApps.find((a) => a.client_id === CLIENT)?.serviceAgentConfig?.a2aBase : undefined };
};
