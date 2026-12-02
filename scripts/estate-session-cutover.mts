// THE SESSION CUT-OVER, DECLARED (spec 448 CR-5; REVIEW2 HOME-integration B2). Writes `SESSION_PROVENANCE_CUTOVER` into
// the estate's declaration (`runtimeSettings`) AND into the runtime's `[env.<id>.vars]` in apps/agent-runtime/wrangler.toml,
// where `deriveVars` puts every declared runtime setting — so the next `wrangler deploy` carries it (a dashboard var is
// wiped by the next deploy: the toml declares the env's vars and keeps none it does not name) and `pnpm check:estate-shape`
// fails a deployment that disagrees. Run it BEFORE the runtime deploy that ships the cut-over, then deploy.
//
//   npx tsx scripts/estate-session-cutover.mts --estate <id> --at <unix seconds>|now
//
// `--at` is the instant the new Home serves (or later). Every Home session issued before it that carries no provenance
// claim is refused by the runtime and its person signs in again; nothing issued after it is touched.
import { readFileSync, writeFileSync } from 'node:fs';
import { runtimeSettingFindings, setWranglerVar, type EstateDeclaration } from './estate-shape.mts';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const id = arg('estate') ?? '';
const atArg = arg('at') ?? '';
if (!/^[a-z][a-z0-9-]{1,30}$/.test(id) || !atArg) { console.error('usage: estate-session-cutover.mts --estate <id> --at <unix seconds>|now'); process.exit(2); }
const at = atArg === 'now' ? String(Math.floor(Date.now() / 1000)) : atArg;

const file = `estates/${id}.estate.json`;
let decl: EstateDeclaration & Record<string, unknown>;
try { decl = JSON.parse(readFileSync(file, 'utf8')); } catch { console.error(`no ${file}`); process.exit(2); }
const next = { ...decl, runtimeSettings: { ...(decl.runtimeSettings ?? {}), SESSION_PROVENANCE_CUTOVER: at } };
const bad = runtimeSettingFindings(next);
if (bad.length) { console.error(bad.map((f) => `${f.what}: ${f.detail}`).join('\n')); process.exit(2); }

const toml = 'apps/agent-runtime/wrangler.toml';
const r = setWranglerVar(toml, id, 'SESSION_PROVENANCE_CUTOVER', at);
writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
console.log(`✓ ${file}: runtimeSettings.SESSION_PROVENANCE_CUTOVER = ${at} (${new Date(Number(at) * 1000).toISOString()})`);
console.log(`✓ ${toml} [env.${id}.vars]: SESSION_PROVENANCE_CUTOVER ${r.changed ? `${r.before ?? '<unset>'} → ${at}` : 'already ' + at}`);
console.log(`next: commit both files, deploy the runtime (wrangler deploy --env ${id}), then pnpm check:estate-shape -- ${id}`);
