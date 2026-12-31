// THE HOME, BUILT ONCE AND FILLED IN. Next writes every public input into the code it builds, so a Home was built
// from source for every estate, and again whenever one input changed: two and a half minutes each time. But almost
// all of a town's estates differ in a handful of values (the estate's id, its Home's host, its names, three
// addresses, its workspaces). So the Home is built ONCE with a stand-in for each of those, and an estate's Home is
// that build with the stand-ins replaced by its values: seconds.
//
// What makes that safe, and what stops it:
//   - a stand-in is a word that occurs nowhere else, so every occurrence is the value;
//   - the forms a value can take by the time it is in the output (lower case, upper case, URL-encoded, HTML-escaped)
//     are replaced by the same form of the real value;
//   - after filling in, no stand-in may remain anywhere, or the build is refused and the estate is built from source;
//   - a value whose form this file does not know (anything outside the characters named below) is never stood in for.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Settings = Record<string, string>;

/** What differs between the estates of one town. */
export interface EstateFacts { id: string; homeHost: string; brand: string; estateName: string; addresses: string[]; workspaces?: string }

const core = 'q7zq';
/** The stand-ins. Addresses are hexadecimal, so they cannot carry the marker: they are told apart by being themselves. */
export function standIns(checksum: (a: string) => string, addresses = 3): EstateFacts {
  return { id: `zz${core}id`, homeHost: `zz${core}home.invalid`, brand: `Zz${core} Brand`, estateName: `Zz${core} Estate`,
    addresses: Array.from({ length: addresses }, (_, i) => checksum('0x' + createHash('sha256').update('ap-home-template-address-' + i).digest('hex').slice(0, 40))) };
}

const SAFE = { id: /^[a-z][a-z0-9-]{1,30}$/, host: /^[a-z0-9.-]{3,120}$/, name: /^[A-Za-z0-9][A-Za-z0-9 .-]{0,60}$/, address: /^0x[0-9a-fA-F]{40}$/ };

/** May this estate's values be stood in for at all? A reason when not: the estate is then built from source. */
export function refusal(f: EstateFacts): string | null {
  if (!SAFE.id.test(f.id)) return 'the estate id';
  if (!SAFE.host.test(f.homeHost)) return 'the Home host';
  if (!SAFE.name.test(f.brand) || !SAFE.name.test(f.estateName)) return 'a name with a character outside letters, digits, space, dot and hyphen';
  if (!f.addresses.every((a) => SAFE.address.test(a))) return 'an address';
  return null;
}

/** [stand-in, value] pairs, longest stand-in first, each in every form it can take in the output. */
export function pairs(f: EstateFacts, stand: EstateFacts, chain: number): [string, string][] {
  const out: [string, string][] = [];
  // The workspace list first and whole: it holds other stand-ins, and it is replaced as the literal it was written as.
  const was = literals(standInWorkspaces(stand, chain)), now = literals(f.workspaces ?? noWorkspaces(f, chain));
  was.forEach((w, i) => out.push([w, now[i]!]));
  const forms = (a: string, b: string, kinds: ('raw' | 'lower' | 'upper' | 'uri' | 'plus' | 'html')[]) => {
    for (const k of kinds) {
      const t = (s: string) => k === 'raw' ? s : k === 'lower' ? s.toLowerCase() : k === 'upper' ? s.toUpperCase() : k === 'uri' ? encodeURIComponent(s) : k === 'plus' ? s.replace(/ /g, '+') : s.replace(/ /g, '&nbsp;');
      if (!out.some(([x]) => x === t(a))) out.push([t(a), t(b)]);
    }
  };
  forms(stand.brand, f.brand, ['raw', 'lower', 'upper', 'uri', 'plus']);
  forms(stand.estateName, f.estateName, ['raw', 'lower', 'upper', 'uri', 'plus']);
  forms(stand.homeHost, f.homeHost, ['raw', 'upper']);
  stand.addresses.forEach((a, i) => forms(a, f.addresses[i]!, ['raw', 'lower']));
  forms(stand.id, f.id, ['raw', 'upper']);
  return out.sort((x, y) => y[0].length - x[0].length);
}

export const WORKSPACES = 'NEXT_PUBLIC_AP_WORKSPACES';
/** The workspace list a template is built with: a valid, empty list that says it is the stand-in. */
export const standInWorkspaces = (stand: EstateFacts, chain: number) => JSON.stringify({ estate: stand.id, chain, home: 'https://' + stand.homeHost, clients: [], standIn: `zz${core}ws` });
/** An estate's own list when it has none yet: the same shape, empty. */
export const noWorkspaces = (f: EstateFacts, chain: number) => JSON.stringify({ estate: f.id, chain, home: 'https://' + f.homeHost, clients: [] });
/** A value written into JavaScript as a string: the two ways a bundler writes it. */
const literals = (v: string): string[] => [JSON.stringify(v), "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"];

/** The inputs a template is built with: this estate's, with each of its own values replaced by the stand-in. */
export function templateInputs(inputs: Settings, f: EstateFacts, stand: EstateFacts, chain: number): Settings {
  const swap: [string, string][] = [[f.homeHost, stand.homeHost], ...f.addresses.map((a, i) => [a, stand.addresses[i]!] as [string, string]), [f.id, stand.id]];
  const out: Settings = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (k === 'NEXT_PUBLIC_BRAND_NAME') { out[k] = stand.brand; continue; }
    if (k === 'NEXT_PUBLIC_ESTATE_NAME') { out[k] = stand.estateName; continue; }
    if (k === WORKSPACES) continue;
    let s = v;
    for (const [a, b] of swap) s = s.split(a).join(b);
    out[k] = s;
  }
  out[WORKSPACES] = standInWorkspaces(stand, chain);
  return out;
}

/** Filling the template's own inputs in must give back the estate's inputs exactly, or the stand-ins do not stand for them. */
export function roundTrips(inputs: Settings, t: Settings, list: [string, string][], f: EstateFacts, chain: number): string | null {
  const fill = (v: string) => { for (const [a, b] of list) v = v.split(a).join(b); return v; };
  for (const [k, v] of Object.entries(t)) {
    const want = k === WORKSPACES ? JSON.stringify(f.workspaces ?? noWorkspaces(f, chain)) : inputs[k];
    const got = k === WORKSPACES ? fill(JSON.stringify(v)) : fill(v);
    if (got !== want) return k;
  }
  return Object.keys(inputs).find((k) => !(k in t)) ?? null;
}

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p); else if (e.isFile()) yield p;
  }
}

// ── TEXT THAT IS COUNTED ─────────────────────────────────────────────────────────────────────────────────────────────
// A prerendered page carries React's stream, and a long text in it is a row `<id>:T<length in bytes, hex>,<text>`. A
// value of another length inside such a text makes the count wrong, and the page then fails to load in the browser.
// So the counts are worked out from the template: each counted text is read whole, filled in, and measured.

/** The React streams inside one file: a page's cache entry (its `rsc`, and the pieces inside its `html`), or a bare stream. */
export function streamsOf(text: string): string[] {
  const pushes = (html: string) => { const out: string[] = []; for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) out.push(JSON.parse(m[1]!) as string); return out.length ? [out.join('')] : []; };
  try {
    const j = JSON.parse(text) as { rsc?: unknown; html?: unknown };
    if (j && typeof j === 'object') return [...(typeof j.rsc === 'string' ? [j.rsc] : []), ...(typeof j.html === 'string' ? pushes(j.html) : [])];
  } catch { /* not a cache entry */ }
  if (/<html[\s>]/i.test(text.slice(0, 4000))) return pushes(text);
  return [text];
}

/** Each counted text of a stream whose count changes when it is filled in: [header before, header after]. Null: the stream could not be read. */
export function recount(stream: string, fill: (s: string) => string): [string, string][] | null {
  const b = Buffer.from(stream, 'utf8'); const out: [string, string][] = [];
  for (let i = 0; i < b.length;) {
    const colon = b.indexOf(0x3a, i);
    if (colon < 0) break;
    const id = b.subarray(i, colon).toString('latin1');
    if (!/^[0-9a-f]+$/.test(id)) { const nl = b.indexOf(0x0a, i); if (nl < 0) break; i = nl + 1; continue; }
    if (b[colon + 1] === 0x54) {
      const comma = b.indexOf(0x2c, colon + 2); const hex = comma < 0 ? '' : b.subarray(colon + 2, comma).toString('latin1');
      if (!/^[0-9a-f]{1,8}$/.test(hex)) return null;
      const n = parseInt(hex, 16), end = comma + 1 + n;
      if (end > b.length) return null;
      const after = Buffer.byteLength(fill(b.subarray(comma + 1, end).toString('utf8')), 'utf8');
      if (after !== n) out.push([`${id}:T${hex},`, `${id}:T${after.toString(16)},`]);
      i = end; continue;
    }
    const nl = b.indexOf(0x0a, colon); if (nl < 0) break; i = nl + 1;
  }
  return out;
}

/** Fills a copy of the template in. Returns what was replaced where, and every stand-in that is still there. */
export function fillIn(template: string, into: string, list: [string, string][], stand: EstateFacts, marker = core) {
  rmSync(into, { recursive: true, force: true });
  cpSync(template, into, { recursive: true });
  const counts: Record<string, number> = {}; const left: string[] = []; let changed = 0;
  const gone = stand.addresses.map((a) => a.toLowerCase().slice(2));
  const fill = (t: string) => { for (const [a, b] of list) t = t.split(a).join(b); return t; };
  let recounted = 0;
  for (const p of files(into)) {
    if (/\.(png|jpe?g|gif|ico|woff2?|ttf|wasm|webp|avif|br|gz)$/i.test(p)) continue;
    const buf = readFileSync(p);
    let s = buf.toString('utf8');
    const lower = s.toLowerCase();
    if (!lower.includes(marker) && !gone.some((a) => lower.includes(a))) continue;
    if (Buffer.from(s, 'utf8').length !== buf.length) { left.push(p + ' (not text)'); continue; }
    // The counts of counted texts, worked out before anything is replaced.
    const heads: [string, string][] = [];
    if (/[0-9a-f]:T[0-9a-f]+,/.test(s)) for (const stream of streamsOf(s)) {
      const r = recount(stream, fill);
      if (r === null) { left.push(p + ' (a counted text could not be read)'); continue; }
      heads.push(...r);
    }
    for (const [a, b] of list) { const n = s.split(a).length - 1; if (n) { counts[a] = (counts[a] ?? 0) + n; s = s.split(a).join(b); } }
    let from = 0;
    for (const [before, after] of heads) {
      const at = s.indexOf(before, from);
      if (at < 0) { left.push(p + ' (a counted text was not found again)'); break; }
      s = s.slice(0, at) + after + s.slice(at + before.length); from = at + after.length; recounted++;
    }
    const after = s.toLowerCase();
    if (after.includes(marker) || gone.some((a) => after.includes(a))) left.push(p);
    writeFileSync(p, s); changed++;
  }
  return { changed, counts, left, recounted };
}

/**
 * FILES A BROWSER KEEPS FOR EVER get a name of their own. A script under `_next/static` is named after its content and
 * served as unchanging; filled in, its content is another estate's (or the same estate's with one more workspace)
 * under the same name, and a browser that has the old one would go on using it. So each such file whose content
 * changed is named after its new content, and every mention of its old name follows. A file that only mentions a
 * renamed one (the loader) has changed too, and is renamed in the next round.
 */
export function rename(template: string, into: string) {
  const rel = 'assets/_next/static'; const renamed: Record<string, string> = {};
  if (!existsSync(join(into, rel))) return renamed;
  for (let round = 0; round < 6; round++) {
    const todo: [string, string, string][] = [];
    for (const p of files(join(into, rel))) {
      const m = /([0-9a-f]{16})\.(js|css)$/.exec(p);
      if (!m || Object.values(renamed).includes(m[1]!)) continue;
      const original = Object.entries(renamed).reduce((q, [was, now]) => q.split(now).join(was), p).replace(into, template);
      const body = readFileSync(p);
      if (existsSync(original) && readFileSync(original).equals(body)) continue;
      todo.push([p, m[1]!, createHash('sha256').update(body).digest('hex').slice(0, 16)]);
    }
    if (!todo.length) {
      // No old name may be mentioned anywhere: a page that asks for one gets nothing.
      for (const p of files(into)) { const buf = readFileSync(p); const was = Object.keys(renamed).find((w) => buf.includes(w)); if (was) throw new Error('an old file name is still mentioned in ' + p); }
      return renamed;
    }
    for (const [p, was, now] of todo) { renameSync(p, p.replace(was, now)); renamed[was] = now; }
    for (const p of files(into)) {
      // Every file, whatever its size: the server's own bundle is the largest and names these files too.
      if (/\.(png|jpe?g|gif|ico|woff2?|ttf|wasm|webp|avif|br|gz)$/i.test(p)) continue;
      const buf = readFileSync(p);
      if (!todo.some(([, was]) => buf.includes(was))) continue;
      let s = buf.toString('utf8');
      for (const [, was, now] of todo) s = s.split(was).join(now);
      writeFileSync(p, s);
    }
  }
  throw new Error('the Home template\'s files did not settle on their names');
}

/** One digest for "this template": the source stamp and the inputs it was built with. */
export const templateKey = (sourceStamp: string, inputs: Settings) => createHash('sha256').update(JSON.stringify([sourceStamp, Object.entries(inputs).sort()])).digest('hex');
export const templateExists = (dir: string) => existsSync(join(dir, 'worker.js'));
