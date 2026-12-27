// CHANGE A BUILT ESTATE'S PAYMENTS: its rules (what it pays for, per badge), its allowance and its daily cap (ap-home #284).
//
// After the build's `vault-custody` step the estate's treasury answers only to its key vault's interactions key, and no
// local key exists. So this signs through the vault itself, as the build does: the town operator's Azure sign-in mints
// the estate runtime's caller token in memory, and the runtime's two vault keys sign (lib/vault-accounts.mts). No raw
// key is made, read or written, and no token is printed.
//
// What it changes, each only when it differs:
//   1. the chain — EstateCredits' daily cap and the treasury's APrim allowance (lib/estate-treasury-chain.mts);
//   2. the Home's ESTATE_SERVICES_JSON — the same document with the new rules, cap and limit (Vercel, plain setting);
//   3. the estate's declaration on its estate/<id> branch — so the next build agrees with what is live;
//   4. the Home, rebuilt from master so the setting takes effect.
// --check (the default) only reads and says what it would do.
//
//   TOWN_DESCRIPTOR_URL=… TOWN_DESCRIPTOR_SIGNER=0x… VERCEL_TOKEN=… [VERCEL_TEAM_ID=…] (RPC_URL=… | ESTATE_ENV_FILE=…) \
//   npx tsx scripts/estate-services.mts --estate <id> [--rule demo-person:20:naming]… [--limit 100] [--daily-cap 1000] [--run]
//
// Exit: 0 done (or nothing to do) · 1 a change failed · 2 usage.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address } from 'viem';
import { parseEstateServicesConfig } from '../apps/home/src/lib/estate-services';
import { wranglerVars } from './estate-shape.mts';
import { azArgs, mintToken, type CvmRun } from './estate-oneclick/kms.mts';
import { resolveTown } from './estate-oneclick/town.mts';
import { estateTreasury } from './lib/estate-treasury-chain.mts';
import { parseServicesArgs, servicesChange } from './lib/estate-services-change.mts';
import { estateVaultAccounts } from './lib/vault-accounts.mts';
import { paymasterServiceOf } from '../apps/shared/src/paymaster-service.ts';

const REPO = process.env.ESTATE_REPO ?? 'agentictrustlabs/ap-home';
let opts: ReturnType<typeof parseServicesArgs>;
try { opts = parseServicesArgs(process.argv.slice(2)); } catch (e) { console.error((e as Error).message); process.exit(2); }
const { estate: id } = opts;
const token = process.env.VERCEL_TOKEN;
if (!token) { console.error('VERCEL_TOKEN is not set: the Home\'s settings live at Vercel'); process.exit(2); }
const team = process.env.VERCEL_TEAM_ID ? `teamId=${process.env.VERCEL_TEAM_ID}` : '';
const vercel = async (path: string, init?: RequestInit) => {
  const r = await fetch(`https://api.vercel.com${path}${team ? (path.includes('?') ? '&' : '?') + team : ''}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};
const git = (...a: string[]) => execFileSync('git', a, { encoding: 'utf8' });

// The estate's record: its declaration and its runtime's settings, from its own branch.
git('fetch', '-q', 'origin', `refs/heads/estate/${id}:refs/remotes/origin/estate/${id}`);
const decl = JSON.parse(git('show', `origin/estate/${id}:estates/${id}.estate.json`));
const dir = mkdtempSync(join(tmpdir(), 'estate-services-'));
writeFileSync(join(dir, 'wrangler.toml'), git('show', `origin/estate/${id}:apps/agent-runtime/wrangler.toml`));
const runtime = wranglerVars(join(dir, 'wrangler.toml'), id);

// The Home's current document and gate.
const project = (await vercel(`/v9/projects/${id}-home`)).body;
if (!project?.id) { console.error(`${id}-home is not a Vercel project this token can see`); process.exit(2); }
const envs = (await vercel(`/v9/projects/${project.id}/env?decrypt=true`)).body?.envs ?? [];
const current = envs.find((e: any) => e.key === 'ESTATE_SERVICES_JSON' && e.target?.includes('production'));
if (!current?.value) { console.error(`${id}-home has no ESTATE_SERVICES_JSON: the build's federation step has not run`); process.exit(2); }
const published = await (await fetch(`https://${decl.homeHost}/connect/estate-services`)).json().catch(() => null) as { gate?: string } | null;
const gate = published?.gate;
if (!gate || !/^0x[0-9a-fA-F]{40}$/.test(gate)) { console.error(`the Home does not report its gate (GET https://${decl.homeHost}/connect/estate-services)`); process.exit(2); }

const TOWN = await resolveTown();
// The chain's RPC (it may carry the town's gateway token): RPC_URL, or the one line of that name in the estate's opened
// keys (ESTATE_ENV_FILE) — read by name, never printed; no key in that file is read.
const envFile = process.env.ESTATE_ENV_FILE;
const rpcUrl = process.env.RPC_URL
  ?? (envFile && existsSync(envFile) ? /^RPC_URL=(.+)$/m.exec(readFileSync(envFile, 'utf8'))?.[1]?.trim().replace(/^'(.*)'$/, '$1') : undefined);
if (!rpcUrl) { console.error('no RPC_URL: set it, or ESTATE_ENV_FILE to the estate\'s opened keys (only its RPC_URL line is read)'); process.exit(2); }
const change = servicesChange({ currentJson: current.value, declared: decl.estateServices, opts });
const parsed = parseEstateServicesConfig(change.json, TOWN.chain.id);
if (!parsed?.credits?.treasury) { console.error('the new document does not parse back with a treasury'); process.exit(1); }

// 1. The chain, signed through the vault.
const cvm: CvmRun = (script) => execFileSync('az', azArgs(TOWN.kms, script), { encoding: 'utf8' });
const accounts = await estateVaultAccounts(runtime, mintToken(cvm, TOWN.kms, id, `${id}-runtime`));
const r = await estateTreasury({
  estate: id, rpcUrl, chainId: TOWN.chain.id, deployment: TOWN.deployment as Record<string, unknown>,
  custodian: accounts.custodian, relayer: accounts.relayer,
  addresses: { agent: decl.agents.estate as Address, treasury: parsed.credits.treasury as Address },
  services: parsed, gate: gate.toLowerCase() as Address, dailyCap: change.dailyCap, limit: change.limit, run: opts.run,
  paymasterService: paymasterServiceOf(process.env), // set by resolveTown from the town's record
});
if (r.code !== 0) { console.error(`the treasury: ${r.error ?? `exit ${r.code}`}`); process.exit(1); }

console.log(`\nthe Home's rules: ${change.rulesChanged ? 'would change' : 'unchanged'}; the declaration: ${change.declChanged ? 'would change' : 'unchanged'}`);
if (!opts.run) { console.log('(--run to do it)'); process.exit(0); }

// 2. The Home's setting.
if (change.rulesChanged) {
  const w = await vercel(`/v10/projects/${project.id}/env?upsert=true`, { method: 'POST', body: JSON.stringify([{ key: 'ESTATE_SERVICES_JSON', value: change.json, type: 'plain', target: ['production', 'preview'] }]) });
  if (w.status >= 300) { console.error(`Vercel refused the setting (${w.status})`); process.exit(1); }
  console.log('  the Home\'s ESTATE_SERVICES_JSON: set');
}
// 3. The declaration, on the estate's own branch (configuration, never a core file).
if (change.declChanged) {
  const path = `repos/${REPO}/contents/estates/${id}.estate.json`;
  const sha = JSON.parse(execFileSync('gh', ['api', `${path}?ref=estate/${id}`], { encoding: 'utf8' })).sha;
  const body = JSON.stringify({ message: `${id}: estate services (rules, limit) changed by scripts/estate-services.mts`, branch: `estate/${id}`, sha, content: Buffer.from(JSON.stringify({ ...decl, estateServices: change.declared }, null, 2) + '\n').toString('base64') });
  execFileSync('gh', ['api', '-X', 'PUT', path, '--input', '-'], { input: body, encoding: 'utf8' });
  console.log(`  the declaration on estate/${id}: updated`);
}
// 4. The Home, rebuilt so the setting takes effect.
if (change.rulesChanged) {
  const [org, repo] = REPO.split('/');
  const dep = await vercel('/v13/deployments', { method: 'POST', body: JSON.stringify({ name: `${id}-home`, project: project.id, target: 'production', gitSource: { type: 'github', org, repo, ref: 'master' } }) });
  if (!dep.body?.id) { console.error(`Vercel would not rebuild the Home (${dep.status})`); process.exit(1); }
  for (let i = 0; ; i++) {
    const st = (await vercel(`/v13/deployments/${dep.body.id}`)).body;
    if (st?.readyState === 'READY') break;
    if (st?.readyState === 'ERROR' || st?.readyState === 'CANCELED' || i > 120) { console.error(`the Home's build ${st?.readyState ?? 'timed out'}`); process.exit(1); }
    await new Promise((ok) => setTimeout(ok, 10_000));
  }
  const now = await (await fetch(`https://${decl.homeHost}/connect/estate-services`)).json() as any;
  const ids = (now?.credits?.rules ?? []).map((x: any) => x.id).sort().join(',');
  if (ids !== change.rules.map((x) => x.id).sort().join(',')) { console.error(`the rebuilt Home publishes rules [${ids}], not the new ones`); process.exit(1); }
  console.log(`  the Home: rebuilt; it publishes rules [${ids}]`);
}
console.log(`\ndone: ${id}'s payments match.`);
