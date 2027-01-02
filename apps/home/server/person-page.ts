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

/**
 * The policy for a page whose one style block is `style`. No script can run; images load from https only; and the only
 * style allowed is the block this response carries, named by its hash — so neither an injected `<style>` nor a `style=`
 * attribute would apply (the page uses none). The team's colour is the one dynamic value in that block, and it is a
 * checked `#rrggbb` before it gets there.
 */
export async function personPageCsp(style: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(style));
  const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return `default-src 'none'; img-src https:; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`;
}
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

const MAX_PHOTOS = 12;
const NEUTRAL = '#1f3a5f';

/** A colour as `#rrggbb`, lower case, or null. The only form that may reach the style block. */
export function hexColor(v: unknown): string | null {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : null;
}
/** WCAG relative luminance of `#rrggbb`. */
function luminance(hex: string): number {
  const ch = (i: number) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}
/** WCAG contrast ratio between two `#rrggbb` colours. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/**
 * The text colour for `hex`: white or near-black, whichever reads better — and plain black for the narrow band of mid
 * tones where neither reaches AA for text (4.5:1). Black or white always does, so the answer always reaches it.
 */
export function readableOn(hex: string): '#ffffff' | '#111111' | '#000000' {
  const best = contrastRatio(hex, '#ffffff') >= contrastRatio(hex, '#111111') ? '#ffffff' : '#111111';
  return contrastRatio(hex, best) >= 4.5 ? best : '#000000';
}

/** The page's one style block. `color` and `on` are checked colours; nothing else in it comes from the projection. */
const styleFor = (color: string, on: string) =>
  `:root{--c:${color};--on:${on}}` +
  '*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}' +
  'body{margin:0;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1c2430;background:#f3f1ec}' +
  'a{color:#0b4f8a}a:focus-visible,.btn:focus-visible{outline:3px solid #0b4f8a;outline-offset:3px;border-radius:6px}' +
  '.hero a:focus-visible,.hero .btn:focus-visible{outline-color:currentColor}' +
  'h1,h2,p{overflow-wrap:anywhere}h1{font-size:clamp(1.9rem,6vw,3rem);line-height:1.1;margin:0;letter-spacing:-.01em}' +
  'h2{font-size:1.15rem;margin:0 0 .6rem;letter-spacing:.01em}p{margin:.6rem 0}' +
  '.hero{position:relative;background:var(--c);color:var(--on);overflow:hidden}' +
  '.hero.pic{color:#fff;border-bottom:6px solid var(--c)}.banner{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}' +
  '.shade{position:absolute;inset:0;background:rgba(0,0,0,.62)}' +
  '.hero-in{position:relative;max-width:46rem;margin:0 auto;padding:2.5rem 1.25rem 2.25rem;display:flex;flex-direction:column;align-items:center;text-align:center;gap:.6rem}' +
  '.portrait{width:9rem;height:9rem;border-radius:50%;object-fit:cover;background:#d9d5cc;border:4px solid currentColor;box-shadow:0 6px 24px rgba(0,0,0,.25)}' +
  '.lead{font-size:1.15rem;margin:0;max-width:34rem}.with{margin:0;font-size:.98rem}.hero a{color:inherit}' +
  '.btn{display:inline-block;padding:.85rem 1.6rem;border-radius:999px;font-weight:700;text-decoration:none;background:var(--c);color:var(--on);box-shadow:0 2px 8px rgba(0,0,0,.18)}' +
  '.hero .btn{margin-top:.6rem;background:var(--on);color:var(--c)}.hero.pic .btn{background:#fff;color:#111}' +
  'main{max-width:46rem;margin:0 auto;padding:1.5rem 1.25rem 2.5rem;display:grid;gap:1.1rem}' +
  '.card{background:#fff;border-radius:14px;padding:1.25rem 1.35rem;box-shadow:0 1px 3px rgba(20,30,45,.08);border-top:4px solid var(--c)}' +
  '.goal{font-size:1.3rem;font-weight:700;margin:0}.note{font-size:.9rem;color:#4a5566}.cta{text-align:center}' +
  '.grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,1fr);gap:.5rem}' +
  '.grid a{display:block;aspect-ratio:1/1;border-radius:10px;overflow:hidden;background:#d9d5cc}' +
  '.grid img{display:block;width:100%;height:100%;object-fit:cover}' +
  '.chips{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:.5rem}' +
  '.chips a,.chips span{display:inline-block;padding:.45rem .95rem;border-radius:999px;background:#eef1f5;color:#1c2430;text-decoration:none;font-weight:600;border:1px solid #d3d9e2}' +
  '.chips a:hover{background:#e2e7ee}' +
  'footer{max-width:46rem;margin:0 auto;padding:0 1.25rem 3rem;font-size:.9rem;color:#4a5566;text-align:center}footer p{margin:.25rem 0}' +
  '.none{max-width:34rem;margin:12vh auto;padding:0 1.25rem;text-align:center}.none h1{font-size:1.8rem;margin-bottom:.6rem}' +
  '@media(min-width:640px){.grid{grid-template-columns:repeat(3,1fr)}.hero-in{padding:3.5rem 1.5rem 3rem}.portrait{width:11rem;height:11rem}.card{padding:1.5rem 1.75rem}}' +
  '@media(min-width:900px){.grid{grid-template-columns:repeat(4,1fr)}}' +
  '@media(prefers-reduced-motion:no-preference){.btn,.chips a,.grid img{transition:transform .15s ease,background-color .15s ease}.btn:hover{transform:translateY(-1px)}.grid a:hover img{transform:scale(1.04)}}';

export interface PersonPageOut { status: 200 | 404; html: string; style: string }

const page = (o: { title: string; style: string; body: string; index: boolean; description?: string; image?: string | null; url?: string }) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  (o.index ? '' : '<meta name="robots" content="noindex">') +
  `<title>${escapeHtml(o.title)}</title>` +
  (o.description ? `<meta name="description" content="${escapeHtml(o.description)}">` : '') +
  (o.index ? `<meta property="og:type" content="profile"><meta property="og:title" content="${escapeHtml(o.title)}">` +
    (o.description ? `<meta property="og:description" content="${escapeHtml(o.description)}">` : '') +
    (o.image ? `<meta property="og:image" content="${escapeHtml(o.image)}"><meta name="twitter:card" content="summary_large_image">` : '') : '') +
  `<style>${o.style}</style></head><body>${o.body}</body></html>`;

const paragraphs = (s: string) => s.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');

/** The one answer for a host nobody holds, a person with no page, a page that is another account's, and an app that is down. */
export function noPersonPage(): PersonPageOut & { status: 404 } {
  const style = styleFor(NEUTRAL, readableOn(NEUTRAL));
  return { status: 404, style, html: page({ title: 'No page here yet', style, index: false,
    body: '<main class="none"><h1>No page here yet</h1><p>Nobody has published a page at this address. If it is yours, it appears here once you publish it.</p></main>' }) };
}

/**
 * The page for `label`, whose name the chain says `holder` holds — or the 404, when the projection is not an object or
 * does not say it is that account's. Pure: the same projection always gives the same page. `style` is the page's one
 * style block, returned beside the page so the response can name it in its policy.
 */
export function renderPersonPage(projection: unknown, holder: string, label: string): PersonPageOut {
  if (!projection || typeof projection !== 'object' || Array.isArray(projection)) return noPersonPage();
  const p = projection as Record<string, unknown>;
  if (typeof p.person !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(holder) || p.person.toLowerCase() !== holder.toLowerCase()) return noPersonPage();
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

  const name = text(p.shown_name, 80) || label;
  const headline = text(p.headline, 160), why = text(p.why_i_ride, 2000, true), story = text(p.story, 8000, true), goal = text(p.goal, 300);
  const photo = httpsUrl(p.photo), give = httpsUrl(p.give_link);
  const teams = (Array.isArray(p.teams) ? p.teams.slice(0, MAX_TEAMS) : []).flatMap((t) => {
    const teamName = text(obj(t).name, 80), site = httpsUrl(obj(t).site);
    return teamName ? [{ name: teamName, site }] : [];
  });
  const siteName = text(obj(p.site).name, 80), siteUrl = httpsUrl(obj(p.site).url);
  const updated = typeof p.updated_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.updated_at) ? p.updated_at.slice(0, 10) : '';
  // The look of the team the person rides with: its colour (a checked `#rrggbb` or the neutral) and its main photo.
  const theme = obj(p.theme);
  const color = hexColor(theme.color) ?? NEUTRAL, on = readableOn(color);
  const banner = httpsUrl(theme.banner);
  const themeTeam = text(obj(theme.team).name, 80);
  const riding = themeTeam ? { name: themeTeam, site: httpsUrl(obj(theme.team).site) } : teams[0] ?? null;
  const photos = [...new Set((Array.isArray(p.photos) ? p.photos : []).map(httpsUrl).filter((u): u is string => !!u))].slice(0, MAX_PHOTOS);

  const link = (href: string, label_: string, cls = '') => `<a${cls ? ` class="${cls}"` : ''} href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(label_)}</a>`;
  const img = (src: string, alt: string, cls: string, lazy = true) => `<img${cls ? ` class="${cls}"` : ''} src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${lazy ? ' loading="lazy"' : ''} decoding="async" referrerpolicy="no-referrer">`;
  const giveButton = give ? link(give, 'Give to my ride', 'btn') : '';
  const body =
    `<header class="hero${banner ? ' pic' : ''}">` +
      (banner ? `${img(banner, '', 'banner', false)}<div class="shade"></div>` : '') +
      `<div class="hero-in">` +
        (photo ? img(photo, `Photo of ${name}`, 'portrait', false) : '') +
        `<h1>${escapeHtml(name)}</h1>` +
        (headline ? `<p class="lead">${escapeHtml(headline)}</p>` : '') +
        (riding ? `<p class="with">Riding with ${riding.site ? link(riding.site, riding.name) : escapeHtml(riding.name)}</p>` : '') +
        giveButton +
      `</div></header>` +
    `<main>` +
      (why ? `<section class="card"><h2>Why I ride</h2>${paragraphs(why)}</section>` : '') +
      (goal ? `<section class="card"><h2>My goal</h2><p class="goal">${escapeHtml(goal)}</p></section>` : '') +
      (story ? `<section class="card"><h2>My story</h2>${paragraphs(story)}</section>` : '') +
      (give ? `<section class="card cta"><h2>Give</h2><p>${giveButton}</p><p class="note">Opens the official giving page at ${escapeHtml(new URL(give).hostname)}. Gifts are made there, never on this page.</p></section>` : '') +
      (photos.length ? `<section class="card"><h2>Photos</h2><ul class="grid">${photos.map((u) => `<li><a href="${escapeHtml(u)}" rel="noopener noreferrer" aria-label="Open photo">${img(u, '', '')}</a></li>`).join('')}</ul></section>` : '') +
      (teams.length ? `<section class="card"><h2>${teams.length === 1 ? 'My team' : 'My teams'}</h2><ul class="chips">${teams.map((t) => `<li>${t.site ? link(t.site, t.name) : `<span>${escapeHtml(t.name)}</span>`}</li>`).join('')}</ul></section>` : '') +
    `</main>` +
    `<footer>${siteName ? `<p>Made on ${siteUrl ? link(siteUrl, siteName) : escapeHtml(siteName)}</p>` : ''}${updated ? `<p>Updated ${escapeHtml(updated)}</p>` : ''}</footer>`;
  const style = styleFor(color, on);
  const description = (headline || why.replace(/\s+/g, ' ') || `${name}'s page`).slice(0, 200);
  return { status: 200, style, html: page({ title: headline ? `${name} — ${headline}` : name, style, body, index: true, description, image: photo ?? banner }) };
}

const answer = async ({ status, html, style }: { status: number; html: string; style: string }, cache = 'public, max-age=60') => new Response(html, { status, headers: {
  'content-type': 'text/html; charset=utf-8', 'content-security-policy': await personPageCsp(style), 'x-content-type-options': 'nosniff',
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
  const out = await answer(renderPersonPage(projection, holder, label));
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
