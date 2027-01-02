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

const MAX_PHOTOS = 12, MAX_TEAM_IMAGES = 4;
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

const INK = '#2b3d47';
const HEAD = '"Barlow Condensed","Roboto Condensed","Arial Narrow","Helvetica Neue Condensed",system-ui,sans-serif';

/**
 * The page's one style block, in the design language of a team's own site: the bar, the two-column hero on the team's
 * colour, full-width bands, the team panel and the footer. `color` is the checked team colour, `on` the text that reads
 * on it and `link` the colour for links on white (the team's when it reads there, ink when not). Nothing else in it
 * comes from the projection.
 */
const styleFor = (color: string, on: string, link: string) =>
  `:root{--team:${color};--on:${on};--link:${link};--ink:${INK};--body:#3d4b53;--muted:#5d6b73;--paper:#f8fafb;--mist:#e1e8ea;--line:#dfe5e7;--head:${HEAD}}` +
  '*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}' +
  'body{margin:0;font:17px/1.6 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--body);background:var(--paper);min-height:100vh;display:flex;flex-direction:column}main{flex:1}' +
  '.wrap{max-width:66rem;margin:0 auto;padding:0 22px}' +
  'h1,h2,.brand b,.footname,.stat{font-family:var(--head);font-stretch:condensed;color:var(--ink);letter-spacing:-.01em;line-height:1.08;margin:0;overflow-wrap:anywhere}' +
  'h1{font-size:clamp(2.3rem,6vw,3.6rem)}h2{font-size:clamp(1.7rem,4vw,2.3rem)}p{margin:.7em 0;overflow-wrap:anywhere}a{color:var(--link)}' +
  'img{max-width:100%;display:block}' +
  'a:focus-visible{outline:3px solid var(--ink);outline-offset:3px;border-radius:4px}.hero a:focus-visible,.panel a:focus-visible,.foot a:focus-visible{outline-color:var(--on)}' +
  '.bar{background:var(--paper);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:10}' +
  '.bar .wrap{display:flex;align-items:center;gap:18px;min-height:58px}' +
  '.brand{display:flex;align-items:center;gap:10px;text-decoration:none;min-width:0}.brand b{color:var(--link);font-size:1.35rem}' +
  '.mark{flex:none;width:34px;height:34px;border-radius:50%;border:2px solid var(--link);color:var(--link);display:grid;place-items:center;font:800 .72rem/1 system-ui}' +
  '.nav{margin-left:auto;display:flex;gap:26px;align-items:center}.nav a{color:var(--ink);text-decoration:none;font-weight:600;font-size:.95rem;padding:6px 0;white-space:nowrap}' +
  '.btn,.nav a.btn{display:inline-block;font-weight:700;font-size:.95rem;text-decoration:none;padding:.7rem 1.35rem;border-radius:7px;background:var(--team);color:var(--on);border:2px solid var(--team)}' +
  '.nav a.btn{padding:.5rem 1.1rem}' +
  '.btn.white{background:var(--on);color:var(--team);border-color:var(--on)}.btn.ghost{background:transparent;color:var(--on);border-color:var(--on)}' +
  '.acts{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}' +
  '.hero{display:grid;grid-template-columns:1fr 1fr;background:var(--team);color:var(--on);min-height:26rem}' +
  '.hero .say{padding:clamp(32px,7vw,90px) 22px clamp(32px,7vw,90px) max(22px,calc((100vw - 66rem)/2 + 22px));align-self:center;min-width:0}' +
  '.hero h1{color:var(--on)}.hero p{max-width:27rem;font-size:1.05rem}.hero .eyebrow,.panel .eyebrow{color:var(--on);font-size:.78rem;margin-bottom:10px}.hero .eyebrow a{color:inherit}' +
  '.hero .pic{position:relative;min-height:16rem;background:var(--mist);overflow:hidden}.hero .pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}' +
  '.hero.solo{grid-template-columns:1fr;min-height:0}.hero.solo .say{padding-right:max(22px,calc((100vw - 66rem)/2 + 22px))}.hero.solo p{max-width:38rem}' +
  'section{padding:clamp(36px,6vw,72px) 0}section.white{background:#fff}' +
  '.two{display:grid;grid-template-columns:1fr 1fr;gap:clamp(24px,5vw,60px);align-items:center}.two>*{min-width:0}.two.flip>:first-child{order:2}.two.top{align-items:start}' +
  '.one{max-width:42rem}' +
  '.eyebrow{font-size:.72rem;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--muted);margin:0 0 6px;font-family:inherit;line-height:1.5}' +
  '.pull{font:italic 400 clamp(1.5rem,3.6vw,2.1rem)/1.3 Georgia,"Times New Roman",serif;color:var(--ink);max-width:34rem;margin:0;border-left:4px solid var(--team);padding-left:18px}' +
  '.pull p{margin:0 0 .5em}.pull p:last-child{margin:0}.pull.long{font-size:1.25rem;line-height:1.5}' +
  '.stat{font-size:clamp(2.2rem,6vw,3.4rem);font-weight:700;color:var(--link)}' +
  '.shot{aspect-ratio:3/2;background:var(--mist);border-radius:10px;overflow:hidden}.shot img{width:100%;height:100%;object-fit:cover}' +
  '.gallery{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(11rem,1fr));gap:10px;margin:22px 0 0}' +
  '.gallery a{display:block;aspect-ratio:1;background:var(--mist);border-radius:10px;overflow:hidden}.gallery img{width:100%;height:100%;object-fit:cover}' +
  '.chips{list-style:none;margin:16px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:8px}' +
  '.chips a,.chips span{display:inline-block;font-size:.9rem;font-weight:600;background:var(--mist);color:var(--ink);border-radius:6px;padding:4px 12px;text-decoration:none}' +
  '.panel{background:var(--team);color:var(--on)}.panel h2{color:var(--on)}.panel p{max-width:30rem;font-size:1.05rem}' +
  '.foot{background:var(--team);color:var(--on);padding:44px 0 26px;border-top:1px solid rgb(127 127 127/.55)}.foot a{color:var(--on)}.footname{color:var(--on);font-size:1.6rem;font-weight:700}' +
  '.footgrid{display:flex;justify-content:space-between;gap:30px;flex-wrap:wrap}.footnav{display:grid;grid-template-columns:1fr 1fr;gap:10px 60px}.footnav a{font-weight:700;text-decoration:none;font-size:.92rem}' +
  '.fine{border-top:1px solid rgb(127 127 127/.55);margin-top:30px;padding-top:16px;font-size:.78rem;line-height:1.5}.fine p{margin:0}' +
  '.none{max-width:34rem;margin:12vh auto;padding:0 22px;text-align:center}.none h1{font-size:2.2rem;margin-bottom:.6rem}' +
  '@media(max-width:760px){.nav a:not(.btn){display:none}.hero,.two{grid-template-columns:1fr}.two.flip>:first-child{order:0}.hero .say{padding:40px 22px}.hero .pic{aspect-ratio:4/3;min-height:0}.hero{min-height:0}}' +
  '@media(max-width:520px){.gallery{grid-template-columns:1fr 1fr}.brand b{font-size:1.15rem}}' +
  '@media(prefers-reduced-motion:no-preference){.btn,.gallery img{transition:transform .15s ease,opacity .15s ease}.btn:hover{opacity:.9}.gallery a:hover img{transform:scale(1.04)}}';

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
const looks = (color: string): [string, string, string] => [color, readableOn(color), contrastRatio(color, '#ffffff') >= 4.5 ? color : INK];

/** The one answer for a host nobody holds, a person with no page, a page that is another account's, and an app that is down. */
export function noPersonPage(): PersonPageOut & { status: 404 } {
  const style = styleFor(...looks(NEUTRAL));
  return { status: 404, style, html: page({ title: 'No page here yet', style, index: false,
    body: '<main class="none"><h1>No page here yet</h1><p>Nobody has published a page at this address. If it is yours, it appears here once you publish it.</p></main>' }) };
}

/** A naming-service label as a name to read: `sam-rider` → `Sam Rider`. Only used when the person published no name. */
export const labelForDisplay = (label: string) => label.split('-').filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ') || label;
/** A page of the team's site, by its `#part`: the https address, or null when the team has no site. */
const teamPage = (site: string | null, part: string) => { if (!site) return null; const u = new URL(site); u.hash = part; return u.toString(); };
/** The letters in a team's round mark: the first of its first two words. */
const initials = (name: string) => name.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean).slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('');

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
  const urls = (v: unknown, max: number) => [...new Set((Array.isArray(v) ? v : []).map(httpsUrl).filter((u): u is string => !!u))].slice(0, max);

  const name = text(p.shown_name, 80) || labelForDisplay(label);
  const headline = text(p.headline, 160), why = text(p.why_i_ride, 2000, true), story = text(p.story, 8000, true), goal = text(p.goal, 300);
  const photo = httpsUrl(p.photo), give = httpsUrl(p.give_link);
  const teams = (Array.isArray(p.teams) ? p.teams.slice(0, MAX_TEAMS) : []).flatMap((t) => {
    const teamName = text(obj(t).name, 80), site = httpsUrl(obj(t).site);
    return teamName ? [{ name: teamName, site }] : [];
  });
  const siteName = text(obj(p.site).name, 80), siteUrl = httpsUrl(obj(p.site).url);
  const updated = typeof p.updated_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.updated_at) ? p.updated_at.slice(0, 10) : '';
  // The look and the words of the team the person rides with. Every part is optional.
  const theme = obj(p.theme);
  const style = styleFor(...looks(hexColor(theme.color) ?? NEUTRAL));
  const banner = httpsUrl(theme.banner);
  const themeTeam = text(obj(theme.team).name, 80);
  const team = themeTeam ? { name: themeTeam, site: httpsUrl(obj(theme.team).site) } : teams[0] ?? null;
  const blurb = text(theme.blurb, 500, true), cause = text(theme.cause, 120);
  const join = httpsUrl(theme.join) ?? teamPage(team?.site ?? null, 'ride'), donate = httpsUrl(theme.give) ?? teamPage(team?.site ?? null, 'donate');
  const photos = urls(p.photos, MAX_PHOTOS);
  // The hero shows the person, or the team's main picture when they have none; the team's other pictures go beside the story and in its panel.
  const heroPic = photo ?? banner;
  const teamPics = [...new Set([...urls(theme.images, MAX_TEAM_IMAGES), ...(banner ? [banner] : [])])].filter((u) => u !== heroPic);
  const storyPic = story ? teamPics[0] ?? null : null;
  const panelPic = teamPics.find((u) => u !== storyPic) ?? null;

  const link = (href: string, label_: string, cls = '') => `<a${cls ? ` class="${cls}"` : ''} href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(label_)}</a>`;
  const img = (src: string, alt: string, lazy = true) => `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${lazy ? ' loading="lazy"' : ''} decoding="async" referrerpolicy="no-referrer">`;
  const teamLinks = team?.site ? [link(teamPage(team.site, 'ride')!, 'Ride with Us'), link(teamPage(team.site, 'donate')!, 'Donate'), link(teamPage(team.site, 'events')!, 'Events & Rides')] : [];
  const brandName = team?.name ?? siteName;
  const brandIn = (team ? `<span class="mark" aria-hidden="true">${escapeHtml(initials(team.name))}</span>` : '') + `<b>${escapeHtml(brandName)}</b>`;
  const brandTo = team ? team.site : siteUrl;
  const bar = brandName
    ? `<header class="bar"><div class="wrap">${brandTo ? `<a class="brand" href="${escapeHtml(brandTo)}" rel="noopener noreferrer">${brandIn}</a>` : `<span class="brand">${brandIn}</span>`}` +
      (team?.site ? `<nav class="nav" aria-label="${escapeHtml(team.name)}">${teamLinks.join('')}${link(team.site, 'Visit the team', 'btn')}</nav>` : '') + `</div></header>`
    : '';
  const heroActs = (give ? link(give, 'Give to my ride', 'btn white') : '') + (team && join ? link(join, 'Join our team', give ? 'btn ghost' : 'btn white') : '');
  const hero =
    `<div class="hero${heroPic ? '' : ' solo'}"><div class="say">` +
      (team ? `<p class="eyebrow">Riding with ${team.site ? link(team.site, team.name) : escapeHtml(team.name)}</p>` : '') +
      `<h1>${escapeHtml(name)}</h1>` +
      (headline ? `<p>${escapeHtml(headline)}</p>` : '') +
      (heroActs ? `<div class="acts">${heroActs}</div>` : '') +
    `</div>${heroPic ? `<div class="pic">${img(heroPic, photo ? `Photo of ${name}` : '', false)}</div>` : ''}</div>`;

  const whyBlock = why ? `<div><h2 class="eyebrow">Why I ride</h2><blockquote class="pull${why.length > 240 ? ' long' : ''}">${paragraphs(why)}</blockquote></div>` : '';
  const goalBlock = goal ? `<div><h2 class="eyebrow">My goal</h2><p class="stat">${escapeHtml(goal)}</p></div>` : '';
  const bands: string[] = [];
  if (whyBlock || goalBlock) bands.push(`<div class="wrap${whyBlock && goalBlock ? ' two top' : ''}">${whyBlock}${goalBlock}</div>`);
  if (story) {
    const words = `<div><h2>My story</h2>${paragraphs(story)}${give ? `<div class="acts">${link(give, 'Give to my ride', 'btn')}</div>` : ''}</div>`;
    bands.push(storyPic ? `<div class="wrap two flip">${words}<div class="shot">${img(storyPic, '')}</div></div>` : `<div class="wrap"><div class="one">${words.slice(5, -6)}</div></div>`);
  }
  if (photos.length) bands.push(`<div class="wrap"><h2>Photos</h2><ul class="gallery">${photos.map((u) => `<li><a href="${escapeHtml(u)}" rel="noopener noreferrer" aria-label="Open photo">${img(u, '')}</a></li>`).join('')}</ul></div>`);
  if (teams.length > 1) bands.push(`<div class="wrap"><h2>My teams</h2><ul class="chips">${teams.map((t) => `<li>${t.site ? link(t.site, t.name) : `<span>${escapeHtml(t.name)}</span>`}</li>`).join('')}</ul></div>`);
  const panelActs = team ? (join ? link(join, 'Join our team', 'btn white') : '') + (donate ? link(donate, 'Donate', 'btn ghost') : '') : '';
  const panelWords = team
    ? `<div>${cause ? `<p class="eyebrow">${escapeHtml(cause)}</p>` : ''}<h2>Ride with ${escapeHtml(team.name)}</h2>` +
      (blurb ? paragraphs(blurb) : `<p>${escapeHtml(name)} rides with ${escapeHtml(team.name)}. Come and ride with us, or cheer the team on.</p>`) +
      (panelActs ? `<div class="acts">${panelActs}</div>` : '') + `</div>`
    : '';
  const panel = team ? `<section class="panel"><div class="wrap${panelPic ? ' two' : ''}">${panelWords}${panelPic ? `<div class="shot">${img(panelPic, '')}</div>` : ''}</div></section>` : '';
  const made = siteName ? `Made on ${siteUrl ? link(siteUrl, siteName) : escapeHtml(siteName)}` : '';
  const fine = [made, updated ? `Updated ${escapeHtml(updated)}` : ''].filter(Boolean).join(' · ');
  const foot =
    `<footer class="foot"><div class="wrap"><div class="footgrid">${brandName ? `<div class="footname">${escapeHtml(brandName)}</div>` : ''}` +
    (teamLinks.length ? `<nav class="footnav" aria-label="Team pages">${teamLinks.join('')}${link(team!.site!, 'Visit the team')}</nav>` : '') +
    `</div>${fine ? `<div class="fine"><p>${fine}</p></div>` : ''}</div></footer>`;
  const body = bar + `<main>${hero}${bands.map((b, i) => `<section${i % 2 ? '' : ' class="white"'}>${b}</section>`).join('')}${panel}</main>` + foot;
  const description = (headline || why.replace(/\s+/g, ' ') || (team ? `${name} rides with ${team.name}` : `${name}'s page`)).slice(0, 200);
  return { status: 200, style, html: page({ title: headline ? `${name} — ${headline}` : name, style, body, index: true, description, image: heroPic }) };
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
