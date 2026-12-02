// LIBRARY + PUBLIC SHELF INVENTORY (spec 448 rollout: "don't lose the publishing stuff for writings and ISL studies").
// Read-only. For each named demo persona (and each organization its key custodies, per the roster) it records, through
// the routes the Home's Library uses:
//   · every Library entry's id, name, folder, kind, version, access policy (own + effective), release (version, signed,
//     signature), size and contentHash — and a metadata digest per entry and over all;
//   · a SAMPLE of ≥ 20 files (oldest, newest, and evenly between) hydrated through `?name=` and hashed (sha256 of bytes);
// and, through the ANONYMOUS public shelf lane (the agent's A2A interface, no credential — scripts/verify-public-shelf.mts):
//   · `library.public.list` (root) count;
//   · `library.public.read` of every PUBLIC sample entry (text sha256 + whether a signed release came with it);
//   · one PRIVATE entry asked for by id on that lane: it must NOT be read (the anonymous-reader fix).
//
//   npx tsx scripts/inventory-library-448.mts --estate faithnet --personas demo-admin,demo-publisher,... --out <file.json>
//   npx tsx scripts/inventory-library-448.mts --compare <before.json> <after.json>     exit 1 on any loss or change
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
// Every request is bounded: a hung read is recorded as an error, never a silent wait.
const realFetch = globalThis.fetch;
globalThis.fetch = ((u: RequestInfo | URL, init?: RequestInit) => realFetch(u, { ...init, signal: AbortSignal.timeout(Number(process.env.INV_TIMEOUT_MS ?? 45_000)) })) as typeof fetch;

type Entry = { id: string; name: string; folder: string; isFolder?: boolean; kind?: string; source?: string; version?: unknown; accessPolicy?: string; effectiveAccessPolicy?: string; release?: { version?: string; signed?: boolean; signature?: string } | null; size?: number; contentHash?: string; createdAt?: string; updatedAt?: string; bytesB64?: string };
type Inv = { owner: string; label: string; ownerKind?: string; source?: string; error?: string; count: number; files: number; folders: number; publicEffective: number; released: number; signedReleases: number; allDigest: string; entries: Record<string, string>; titles: Record<string, string>; sample: Record<string, { name: string; bytesSha256: string | null }>; anon: { endpoint?: string; error?: string; listCount?: number; reads: Record<string, { read: boolean; textSha256?: string; releaseSigned?: boolean }>; privateProbe?: { id: string; read: unknown; leaked: boolean } } };

if (process.argv.includes('--compare')) {
  const i = process.argv.indexOf('--compare');
  const [a, b] = [process.argv[i + 1]!, process.argv[i + 2]!].map((f) => JSON.parse(readFileSync(f, 'utf8')) as { inventories: Inv[] });
  const problems: string[] = []; const notes: string[] = [];
  for (const x of a.inventories) {
    const y = b.inventories.find((z) => z.owner === x.owner);
    if (!y) { problems.push(`${x.label}: absent after`); continue; }
    if (x.error && !y.error) notes.push(`${x.label}: unreadable before (${x.error}), readable after`);
    if (y.error && !x.error) { problems.push(`${x.label}: unreadable after: ${y.error}`); continue; }
    for (const k of ['count', 'files', 'folders', 'publicEffective', 'released', 'signedReleases'] as const) if ((y[k] as number) < (x[k] as number)) problems.push(`${x.label}: ${k} ${x[k]} → ${y[k]}`); else if (y[k] !== x[k]) notes.push(`${x.label}: ${k} ${x[k]} → ${y[k]}`);
    for (const [id, d] of Object.entries(x.entries)) { if (!(id in y.entries)) problems.push(`${x.label}: entry ${id} (${x.titles[id]}) missing after`); else if (y.entries[id] !== d) problems.push(`${x.label}: entry ${id} (${x.titles[id]}) metadata changed`); }
    for (const [id, s] of Object.entries(x.sample)) if (y.sample[id] && y.sample[id]!.bytesSha256 !== s.bytesSha256) problems.push(`${x.label}: sample ${id} (${s.name}) bytes changed ${s.bytesSha256?.slice(0, 12)} → ${y.sample[id]!.bytesSha256?.slice(0, 12)}`);
    if ((y.anon.listCount ?? 0) < (x.anon.listCount ?? 0)) problems.push(`${x.label}: anonymous shelf list ${x.anon.listCount} → ${y.anon.listCount}`);
    for (const [id, r] of Object.entries(x.anon.reads)) { const s = y.anon.reads[id]; if (r.read && (!s || !s.read)) problems.push(`${x.label}: public ${id} no longer reads anonymously`); else if (r.read && s && r.textSha256 !== s.textSha256) problems.push(`${x.label}: public ${id} anonymous text changed`); }
    if (y.anon.privateProbe?.leaked) problems.push(`${x.label}: PRIVATE entry ${y.anon.privateProbe.id} read anonymously`);
    if (y.allDigest !== x.allDigest) notes.push(`${x.label}: all-entries digest ${x.allDigest.slice(0, 12)} → ${y.allDigest.slice(0, 12)}`);
  }
  console.log(notes.map((n) => `note: ${n}`).join('\n'));
  console.log(problems.length ? problems.map((p) => `PROBLEM: ${p}`).join('\n') : 'AFTER == BEFORE: no entry missing, no metadata or sampled bytes changed, no count lower, every public sample still reads anonymously');
  process.exit(problems.length ? 1 : 0);
}

const estate = arg('estate') ?? '';
const decl = JSON.parse(readFileSync(`estates/${estate}.estate.json`, 'utf8')) as { homeHost: string; zone: string; altZones?: string[] };
const HOME = `https://${decl.homeHost}`;
const ZONES = [decl.zone, ...(decl.altZones ?? [])];
const handles = (arg('personas') ?? '').split(',').filter(Boolean);
const outFile = arg('out');
if (!handles.length || !outFile) { console.error('usage: --estate <id> --personas a,b --out <file>'); process.exit(2); }
const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 200), _status: r.status }; } };
const roster = (await j(await fetch(`${HOME}/connect/demo-personas`))).personas as { handle: string; sa: string; custodies?: { sa: string; name?: string }[] }[];

const metaDigest = (e: Entry) => sha(JSON.stringify([e.id, e.name, e.folder, !!e.isFolder, e.kind ?? null, e.source ?? null, e.version ?? null, e.accessPolicy ?? null, e.effectiveAccessPolicy ?? null, e.release?.version ?? null, e.release?.signed ?? null, e.release?.signature ?? null, e.size ?? null, e.contentHash ?? null]));
async function laneFor(agent: string): Promise<{ endpoint?: string; error?: string }> {
  // The card is the only way to find the interface (apps/home/src/lib/public-shelf.ts); the card host is the name's
  // host in the estate's A2A zone: `<label>.<zone>` for a `.me` name, `<label>-<type>.<zone>` otherwise. (The Home's
  // `/published/shelf` takes one label and so cannot name these hosts — a separate, pre-existing defect.)
  const nm = await j(await fetch(`${HOME}/connect/reverse-name?address=${agent}`));
  const name = String(nm.name ?? '');
  const [label, type] = name.split('.');
  if (!label || !type) return { error: `no name for ${agent}` };
  const why: string[] = [];
  for (const zone of ZONES) {
    const host = `${type === 'me' ? label : `${label}-${type}`}.${zone}`;
    const card = await fetch(`https://${host}/.well-known/agent-card.json`).then(j).catch((e: unknown) => ({ _err: String((e as Error)?.cause ?? e) }));
    const url = (card.supportedInterfaces ?? []).find((i: { protocolBinding?: string }) => i.protocolBinding === 'JSONRPC')?.url ?? card.supportedInterfaces?.[0]?.url ?? card.url;
    if (url) return { endpoint: url };
    why.push(`${host}: ${JSON.stringify(card).slice(0, 80)}`);
  }
  return { error: `${name}: no card names an interface (${why.join('; ')})` };
}
async function lane(endpoint: string, data: Record<string, unknown>) {
  const r = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: `inv-${Math.random().toString(36).slice(2)}`, role: 'ROLE_USER', parts: [{ data }] } } }) });
  const b = await j(r) as { result?: { parts?: { data?: Record<string, any> }[] } };
  return b.result?.parts?.find((p) => p.data)?.data ?? { _status: r.status, _body: JSON.stringify(b).slice(0, 160) };
}

async function inventory(label: string, owner: string, session: string, org?: string): Promise<Inv> {
  const q = org ? `?org=${org}` : '';
  const inv: Inv = { owner: owner.toLowerCase(), label, count: 0, files: 0, folders: 0, publicEffective: 0, released: 0, signedReleases: 0, allDigest: '', entries: {}, titles: {}, sample: {}, anon: { reads: {} } };
  const g = await j(await fetch(`${HOME}/connect/library${q}`, { headers: { authorization: `Bearer ${session}` } }));
  if (!Array.isArray(g.artifacts)) { inv.error = JSON.stringify(g).slice(0, 200); return inv; }
  const arts = g.artifacts as Entry[];
  inv.ownerKind = g.ownerKind; inv.source = g.source;
  inv.count = arts.length; inv.folders = arts.filter((a) => a.isFolder).length; inv.files = inv.count - inv.folders;
  inv.publicEffective = arts.filter((a) => a.effectiveAccessPolicy === 'public').length;
  inv.released = arts.filter((a) => a.release).length; inv.signedReleases = arts.filter((a) => a.release?.signed).length;
  for (const a of arts) { inv.entries[a.id] = metaDigest(a); inv.titles[a.id] = `${a.folder ? `${a.folder}/` : ''}${a.name}`; }
  inv.allDigest = sha(Object.keys(inv.entries).sort().map((k) => `${k}:${inv.entries[k]}`).join('\n'));
  // sample: oldest, newest, evenly between (files only), ≥ 20
  const files = arts.filter((a) => !a.isFolder).sort((a, b) => String(a.createdAt ?? a.updatedAt ?? '').localeCompare(String(b.createdAt ?? b.updatedAt ?? '')) || a.id.localeCompare(b.id));
  const n = Math.min(24, files.length);
  const pick = new Set<number>(); for (let i = 0; i < n; i++) pick.add(Math.round((i * (files.length - 1)) / Math.max(1, n - 1)));
  const sample = [...pick].map((i) => files[i]!);
  for (const a of sample) {
    let bytes: string | null = a.bytesB64 ?? null;
    if (!bytes && a.source === 'blob') {
      const h = await j(await fetch(`${HOME}/connect/library${q ? `${q}&` : '?'}folder=${encodeURIComponent(a.folder)}&name=${encodeURIComponent(a.name)}`, { headers: { authorization: `Bearer ${session}` } }));
      bytes = ((h.artifacts ?? []) as Entry[]).find((x) => x.id === a.id)?.bytesB64 ?? null;
    }
    inv.sample[a.id] = { name: inv.titles[a.id]!, bytesSha256: bytes ? sha(Buffer.from(bytes, 'base64')) : null };
  }
  // anonymous lane
  const ln = await laneFor(owner);
  if (!ln.endpoint) { inv.anon.error = ln.error; return inv; }
  inv.anon.endpoint = ln.endpoint;
  const list = await lane(ln.endpoint, { skill: 'library.public.list' });
  inv.anon.listCount = Array.isArray(list.files) ? list.files.length : undefined;
  if (inv.anon.listCount === undefined) inv.anon.error = `list: ${JSON.stringify(list).slice(0, 160)}`;
  for (const a of sample.filter((x) => x.effectiveAccessPolicy === 'public')) {
    const r = await lane(ln.endpoint, { skill: 'library.public.read', id: a.id });
    inv.anon.reads[a.id] = { read: r.read === true, ...(typeof r.text === 'string' ? { textSha256: sha(r.text) } : {}), releaseSigned: r.file?.release?.signed === true };
  }
  const priv = files.find((a) => a.effectiveAccessPolicy === 'private');
  if (priv) { const r = await lane(ln.endpoint, { skill: 'library.public.read', id: priv.id }); inv.anon.privateProbe = { id: priv.id, read: r.read ?? null, leaked: r.read === true || typeof r.text === 'string' }; }
  return inv;
}

const inventories: Inv[] = [];
for (const h of handles) {
  const p = roster.find((x) => x.handle === h);
  if (!p) { console.log(`${h}: not on the roster`); continue; }
  const si = await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: h, client_id: 'demo-web' }) }).then(j).catch((e: unknown) => ({ error: String(e) }));
  if (!si.homeSession) { inventories.push({ owner: p.sa.toLowerCase(), label: h, error: `sign-in: ${JSON.stringify(si).slice(0, 160)}`, count: 0, files: 0, folders: 0, publicEffective: 0, released: 0, signedReleases: 0, allDigest: '', entries: {}, titles: {}, sample: {}, anon: { reads: {} } }); continue; }
  for (const [label, owner, org] of [[h, p.sa, undefined], ...(p.custodies ?? []).map((c) => [`${h}→${c.name ?? c.sa}`, c.sa, c.sa] as const)] as [string, string, string | undefined][]) {
    const inv = await inventory(label, owner, si.homeSession, org).catch((e: unknown) => ({ owner: owner.toLowerCase(), label, error: `inventory failed: ${String((e as Error)?.message ?? e)}`, count: 0, files: 0, folders: 0, publicEffective: 0, released: 0, signedReleases: 0, allDigest: '', entries: {}, titles: {}, sample: {}, anon: { reads: {} } }) as Inv);
    inventories.push(inv);
    console.log(`${label.padEnd(34)} ${inv.error ? `ERROR ${inv.error}` : `${inv.count} entries (${inv.files} files, ${inv.folders} folders) · public ${inv.publicEffective} · released ${inv.released} (signed ${inv.signedReleases}) · sample ${Object.keys(inv.sample).length} (${Object.values(inv.sample).filter((s) => s.bytesSha256).length} with bytes) · anon list ${inv.anon.listCount ?? inv.anon.error} · anon reads ${Object.values(inv.anon.reads).filter((r) => r.read).length}/${Object.keys(inv.anon.reads).length}${inv.anon.privateProbe ? ` · private probe ${inv.anon.privateProbe.leaked ? 'LEAKED' : 'refused'}` : ''} · digest ${inv.allDigest.slice(0, 12)}`}`);
  }
}
writeFileSync(outFile, `${JSON.stringify({ estate, home: HOME, at: new Date().toISOString(), inventories }, null, 1)}\n`);
console.log(`→ ${outFile}`);
