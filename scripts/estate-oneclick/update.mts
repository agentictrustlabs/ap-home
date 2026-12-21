// UPDATE A BUILT ESTATE'S SERVICES TO THE HOME REPOSITORY'S MASTER — no rebuild, no request, no key.
//
// A built estate's four Workers were deployed by its build from estate/<id>. A fix that lands on master afterwards
// (a route, a check) reaches them only through this: the estate-update workflow checks out estate/<id>, merges master
// into it, and runs this file, which deploys the vault (and applies its database migrations), then the runtime, the
// edge and the Home MCP — each with the estate's own `[env.<id>]` section, so its settings and secrets stay as they
// are — and waits for each to answer /health. The Home is rebuilt separately (`ap-studio estate update`, Vercel).
// Nothing here reads, makes or prints a key; Cloudflare's token comes from the workflow's environment.
//
//   npx tsx scripts/estate-oneclick/update.mts --estate <id> [--dry]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { TOML_PATHS, type App } from './env-blocks.mts';

/** This estate's section of a wrangler.toml: from its `[env.<id>]` header to the next estate's. Pure. */
export function estateSection(toml: string, id: string): string {
  const envOf = (line: string) => /^\[+env\.([a-z0-9-]+)[.\]]/.exec(line)?.[1];
  const lines = toml.split('\n');
  const from = lines.findIndex((l) => envOf(l) === id);
  if (from < 0) return '';
  const to = lines.findIndex((l, i) => i > from && envOf(l) !== undefined && envOf(l) !== id);
  return lines.slice(from, to < 0 ? undefined : to).join('\n');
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
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(id) || !args.includes('--estate')) { console.error('usage: update.mts --estate <id> [--dry]'); process.exit(2); }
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
