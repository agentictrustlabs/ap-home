// UPDATE A BUILT ESTATE'S SERVICES TO THE HOME REPOSITORY'S MASTER — no rebuild, no request, no key.
//
// A built estate's four Workers were deployed by its build from estate/<id>. A fix that lands on master afterwards
// (a route, a check) reaches them only through this: the estate-update workflow checks out estate/<id>, merges master
// into it, and runs this file, which deploys the vault (and applies its database migrations), then the runtime, the
// edge and the Home MCP — each with the estate's own `[env.<id>]` section, so its settings and secrets stay as they
// are — and waits for each to answer /health. The Home is rebuilt separately (`ap-studio estate update`, Vercel).
// Nothing here reads, makes or prints a key; Cloudflare's token comes from the workflow's environment.
//
// With --town-descriptor <url> (a town that publishes one), the settings the build stamps from the town's signed record
// are brought up to date first — today the town's paymaster service (PAYMASTER_SERVICE, ERC-7677): an estate built before
// its town's paymaster had a verifying signer takes it here, without a rebuild. The edit is written to the estate's own
// runtime section; the workflow commits it to estate/<id>.
//
//   npx tsx scripts/estate-oneclick/update.mts --estate <id> [--town-descriptor <url>] [--dry]
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { TOML_PATHS, type App } from './env-blocks.mts';
import { loadTown, townFromDescriptor } from './town.mts';
import { paymasterServiceForDeployment } from '../estate-shape.mts';

/** This estate's section of a wrangler.toml: from its `[env.<id>]` header to the next estate's. Pure. */
export function estateSection(toml: string, id: string): string {
  const envOf = (line: string) => /^\[+env\.([a-z0-9-]+)[.\]]/.exec(line)?.[1];
  const lines = toml.split('\n');
  const from = lines.findIndex((l) => envOf(l) === id);
  if (from < 0) return '';
  const to = lines.findIndex((l, i) => i > from && envOf(l) !== undefined && envOf(l) !== id);
  return lines.slice(from, to < 0 ? undefined : to).join('\n');
}

/**
 * THE TOWN'S SETTINGS ON A BUILT ESTATE, from the town's record: `PAYMASTER_SERVICE` in the estate's runtime vars is set
 * when the record has a paymaster verifying signer and removed when it does not — exactly what the build stamps
 * (run.mts retownVars). Only this estate's `[env.<id>.vars]` is touched. Pure.
 */
export function townSettingsEdit(runtimeToml: string, id: string, deployment: Record<string, unknown>): { toml: string; changed: string[] } {
  const head = `[env.${id}.vars]`;
  const at = runtimeToml.indexOf(head + '\n');
  if (at < 0) throw new Error(`${TOML_PATHS.runtime} has no ${head}: this is not a built estate on this branch`);
  const end = runtimeToml.indexOf('\n[', at + head.length);
  const block = runtimeToml.slice(at, end < 0 ? undefined : end);
  const want = paymasterServiceForDeployment(deployment);
  const re = /^PAYMASTER_SERVICE\s*=\s*"([^"]*)"\s*$/m;
  const have = re.exec(block)?.[1] ?? null;
  if (have === want) return { toml: runtimeToml, changed: [] };
  const next = want === null
    ? block.replace(/^PAYMASTER_SERVICE\s*=.*\n?/m, '')
    : have === null ? block.replace(head, `${head}\nPAYMASTER_SERVICE = "${want}"`) : block.replace(re, `PAYMASTER_SERVICE = "${want}"`);
  return { toml: runtimeToml.slice(0, at) + next + (end < 0 ? '' : runtimeToml.slice(end)), changed: [`PAYMASTER_SERVICE: ${have ?? '<unset>'} → ${want ?? '<unset>'}`] };
}

/** What the update does, in order. Pure: the tests read it, and --dry prints it. */
export function updatePlan(tomls: Record<App, string>, id: string): { cmd: string[]; cwd: string }[] {
  const own = (app: App) => { const s = estateSection(tomls[app], id); if (!s) throw new Error(`${TOML_PATHS[app]} has no [env.${id}]: this is not a built estate on this branch`); return s; };
  const db = /database_name\s*=\s*"([^"]+)"/.exec(own('vault'))?.[1];
  if (!db) throw new Error(`no D1 database_name in [env.${id}] of ${TOML_PATHS.vault}`);
  const deploy = (app: App) => ({ cmd: ['npx', '--no', 'wrangler', 'deploy', '--env', id, '-c', 'wrangler.toml'], cwd: dirname(TOML_PATHS[app]) });
  for (const app of ['runtime', 'edge', 'homeMcp'] as App[]) own(app);
  return [
    deploy('vault'),
    { cmd: ['npx', '--no', 'wrangler', 'd1', 'migrations', 'apply', db, '--remote', '--env', id, '-c', TOML_PATHS.vault], cwd: '.' },
    deploy('runtime'), deploy('edge'), deploy('homeMcp'),
  ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const id = args[args.indexOf('--estate') + 1] ?? '';
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(id) || !args.includes('--estate')) { console.error('usage: update.mts --estate <id> [--town-descriptor <url>] [--dry]'); process.exit(2); }
  const descriptorUrl = args.includes('--town-descriptor') ? (args[args.indexOf('--town-descriptor') + 1] ?? '') : '';
  if (descriptorUrl) {
    // The town's signed descriptor, checked as the build checks it (town.mts); its record says the town's settings.
    if (!/^https:\/\/\S+$/.test(descriptorUrl)) { console.error('--town-descriptor must be an https URL'); process.exit(2); }
    const r = await fetch(descriptorUrl, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) { console.error(`the town's descriptor did not answer (${r.status})`); process.exit(1); }
    const town = await townFromDescriptor(await r.json() as never, { url: descriptorUrl, template: loadTown('faithchain'), expectSigner: process.env.TOWN_DESCRIPTOR_SIGNER || undefined });
    const edit = townSettingsEdit(readFileSync(TOML_PATHS.runtime, 'utf8'), id, town.deployment ?? {});
    for (const c of edit.changed) console.log(`${args.includes('--dry') ? 'would set' : 'set'} ${c}   (${town.town}'s record)`);
    if (!edit.changed.length) console.log(`the town's settings: as ${town.town}'s record says`);
    if (edit.changed.length && !args.includes('--dry')) writeFileSync(TOML_PATHS.runtime, edit.toml);
  }
  const tomls = Object.fromEntries(Object.entries(TOML_PATHS).map(([a, p]) => [a, readFileSync(p, 'utf8')])) as Record<App, string>;
  const decl = JSON.parse(readFileSync(`estates/${id}.estate.json`, 'utf8')) as { hosts?: Record<string, string> };
  let plan: ReturnType<typeof updatePlan>;
  try { plan = updatePlan(tomls, id); } catch (e) { console.error((e as Error).message); process.exit(1); }
  for (const s of plan) {
    console.log(`$ (${s.cwd}) ${s.cmd.join(' ')}`);
    if (!args.includes('--dry')) execFileSync(s.cmd[0]!, s.cmd.slice(1), { cwd: s.cwd, stdio: 'inherit' });
  }
  if (args.includes('--dry')) process.exit(0);
  // Each service must answer after its deploy, or the update did not take.
  for (const app of ['vault', 'runtime', 'edge', 'homeMcp']) {
    const host = decl.hosts?.[app];
    if (!host) continue;
    let ok = false;
    for (let i = 0; i < 36 && !ok; i++) { ok = await fetch(`${host}/health`).then((r) => r.status === 200, () => false); if (!ok) await new Promise((r) => setTimeout(r, 5000)); }
    console.log(`${ok ? '✓' : '✗'} ${app} ${host}/health`);
    if (!ok) process.exit(1);
  }
  console.log(`\n✓ ${id}'s services run this commit of master.`);
}
