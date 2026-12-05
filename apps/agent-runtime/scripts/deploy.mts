/**
 * deploy.mts — `wrangler deploy`, after the VAULT PREFLIGHT (docs/design/library-paged-catalog.md).
 *
 * This runtime reads every owner's Library index through the vault's catalog door (`get_catalog_records`). Deployed
 * against a vault that predates it, every Library read and save fails closed ("deploy apps/vault first") — for every
 * owner. So before deploying, ask the vault this environment talks to (`MCP_URL` in wrangler.toml for `--env`, or
 * `VAULT_URL`) for `/health` and refuse unless it says `catalogDoor: ap.catalog.paged.v2`.
 *
 *   pnpm --filter @ap-home/agent-runtime run deploy -- --env faithnet
 *
 * Every argument is passed to `wrangler deploy`. `--skip-vault-preflight` (with VAULT_PREFLIGHT_ACK=deploy-without-catalog-door)
 * skips the check — only for an environment with no vault at all. A BARE `wrangler deploy --env faithnet|impact-agent`
 * runs the same check too: wrangler.toml gives those environments a `build.command` of `deploy.mts --preflight-only`.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { studioBindingPresent, verifyFaithnetStudio } from './studio-deploy-check.mjs';

export const deploymentArgs = (args: string[]) => args.filter(arg => arg !== '--');

export const CATALOG_DOOR = 'ap.catalog.paged.v2';

/** The `--env` named in wrangler's arguments, if any. */
export function envOf(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--env' || a === '-e') return args[i + 1] ?? null;
    if (a.startsWith('--env=')) return a.slice(6);
  }
  return null;
}

/** MCP_URL for an environment, from wrangler.toml ([vars] for none, [env.<name>.vars] otherwise). */
export function mcpUrlOf(toml: string, env: string | null): string | null {
  const want = env ? `[env.${env}.vars]` : '[vars]';
  let inSection = false;
  for (const line of toml.split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) { inSection = t === want; continue; }
    if (!inSection) continue;
    const m = /^MCP_URL\s*=\s*"([^"]+)"/.exec(t);
    if (m) return m[1]!;
  }
  return null;
}

/** The preflight: the vault's /health must name the catalog door. Returns null when it does, else why not. */
export async function vaultPreflight(vaultUrl: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  let res: Response;
  try { res = await fetchImpl(`${vaultUrl.replace(/\/+$/, '')}/health`); } catch (e) { return `the vault at ${vaultUrl} did not answer (${e instanceof Error ? e.message : String(e)})`; }
  if (!res.ok) return `the vault at ${vaultUrl} answered /health with ${res.status}`;
  const body = (await res.json().catch(() => null)) as { catalogDoor?: string } | null;
  if (body?.catalogDoor !== CATALOG_DOOR) return `the vault at ${vaultUrl} does not serve the paged Library index's door (catalogDoor ${JSON.stringify(body?.catalogDoor ?? null)}, need ${CATALOG_DOOR}) — deploy apps/vault first`;
  return null;
}

/** The Dockerfiles of an environment's containers (`[[env.<name>.containers]]` → `image`), as written in wrangler.toml. */
export function containerImagesOf(toml: string, env: string | null): string[] {
  if (!env) return [];
  const out: string[] = [];
  let inSection = false;
  for (const line of toml.split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) { inSection = t === `[[env.${env}.containers]]`; continue; }
    if (!inSection) continue;
    const m = /^image\s*=\s*"([^"]+)"/.exec(t);
    if (m && /Dockerfile[^/]*$/.test(m[1]!)) out.push(m[1]!);
  }
  return out;
}

/** The local build inputs a Dockerfile COPYs or ADDs (from its own directory, the build context) that are not there. */
export function missingDockerInputs(dockerfile: string, contextDir: string, exists: (p: string) => boolean = existsSync, list: (dir: string) => string[] = (d) => { try { return readdirSync(d); } catch { return []; } }): string[] {
  const missing: string[] = [];
  for (const raw of dockerfile.split('\n')) {
    const t = raw.trim();
    if (!/^(COPY|ADD)\s/i.test(t)) continue;
    const words = t.split(/\s+/).slice(1);
    if (words.some((w) => w.startsWith('--from'))) continue; // another stage's output, not this tree's
    const parts = words.filter((w) => !w.startsWith('--'));
    for (const src of parts.slice(0, -1)) {
      if (/^https?:\/\//.test(src)) continue;
      const full = join(contextDir, src);
      if (src.includes('*')) {
        const re = new RegExp(`^${src.split('/').pop()!.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        if (!list(dirname(full)).some((f) => re.test(f))) missing.push(src);
      } else if (!exists(full)) missing.push(src);
    }
  }
  return missing;
}

/** For each of the environment's container images, the build inputs missing from this tree (only images missing some). */
export function absentContainerInputs(toml: string, env: string | null, appDir: string, read: (p: string) => string = (p) => readFileSync(p, 'utf8'), exists?: (p: string) => boolean): Array<{ image: string; missing: string[] }> {
  return containerImagesOf(toml, env).flatMap((image) => {
    const path = resolve(appDir, image);
    let text: string;
    try { text = read(path); } catch { return [{ image, missing: [image] }]; }
    const missing = missingDockerInputs(text, dirname(path), exists);
    return missing.length ? [{ image, missing }] : [];
  });
}

/**
 * WHEN A CONTAINER CANNOT BE BUILT FROM THIS TREE (the holder-prover's proving keys are gitignored and live only in the
 * owner's checkout): the Worker deploys with `--containers-rollout none` — no container is built or updated, the live
 * container applications keep the images they run — and says so loudly. Asked for a rollout explicitly, it refuses instead:
 * a rollout that cannot build is not something to quietly not do. Returns the arguments to pass, or why not.
 */
export function containerRolloutPlan(args: readonly string[], absent: ReadonlyArray<{ image: string; missing: string[] }>): { args: string[]; warning?: string } | { error: string } {
  if (!absent.length) return { args: [...args] };
  const what = absent.map((a) => `${a.image} (missing: ${a.missing.join(', ')})`).join('; ');
  const asked = args.find((a, i) => a.startsWith('--containers-rollout=') || (a === '--containers-rollout' && args[i + 1]));
  const askedValue = asked === '--containers-rollout' ? args[args.indexOf(asked) + 1] : asked?.slice('--containers-rollout='.length);
  if (askedValue && askedValue !== 'none') return { error: `--containers-rollout ${askedValue} needs every container image to build, and this tree cannot build ${what}. Deploy from a tree that has them, or pass --containers-rollout none.` };
  return {
    args: askedValue ? [...args] : [...args, '--containers-rollout', 'none'],
    warning: `CONTAINERS NOT BUILT OR UPDATED: this tree cannot build ${what}. Deploying the Worker with --containers-rollout none — every container application keeps the image it runs now. To change a container, deploy from a tree that has its inputs.`,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // pnpm run deploy -- --env faithnet can retain the separator. Never forward it: wrangler then ignores --env.
  const args = deploymentArgs(process.argv.slice(2));
  // `--preflight-only`: the check alone — what wrangler.toml's per-environment `build.command` runs, so even a bare
  // `wrangler deploy --env <name>` stops here against a vault without the door.
  const only = args.includes('--preflight-only');
  const skip = args.includes('--skip-vault-preflight') || process.env.VAULT_PREFLIGHT_ACK === 'deploy-without-catalog-door';
  const wranglerArgs = args.filter((a) => a !== '--skip-vault-preflight' && a !== '--preflight-only');
  const faithnet = envOf(wranglerArgs) === 'faithnet';
  if (faithnet) {
    const { experimental_readRawConfig } = await import('wrangler');
    const { rawConfig } = experimental_readRawConfig({ config: fileURLToPath(new URL('../wrangler.toml', import.meta.url)) });
    if (!studioBindingPresent(rawConfig.env?.faithnet?.services)) {
      console.error('Faithnet deployment requires the WANDERWELL_STUDIO service binding to ap-family / StudioProviderOperations.');
      process.exit(1);
    }
  }
  if (args.includes('--skip-vault-preflight') && process.env.VAULT_PREFLIGHT_ACK !== 'deploy-without-catalog-door') {
    console.error('--skip-vault-preflight needs VAULT_PREFLIGHT_ACK=deploy-without-catalog-door');
    process.exit(1);
  }
  if (!skip) {
    const env = envOf(wranglerArgs);
    const url = process.env.VAULT_URL ?? mcpUrlOf(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'), env);
    if (!url) { console.error(`vault preflight: no MCP_URL for ${env ? `--env ${env}` : 'the top-level env'} in wrangler.toml (set VAULT_URL)`); process.exit(1); }
    const why = await vaultPreflight(url);
    if (why) { console.error(`vault preflight FAILED: ${why}. Not deploying.`); process.exit(1); }
    console.log(`vault preflight ok: ${url} serves ${CATALOG_DOOR}`);
  }
  if (only) process.exit(0);
  const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const plan = containerRolloutPlan(wranglerArgs, absentContainerInputs(readFileSync(join(appDir, 'wrangler.toml'), 'utf8'), envOf(wranglerArgs), appDir));
  if ('error' in plan) { console.error(`container preflight FAILED: ${plan.error} Not deploying.`); process.exit(1); }
  if (plan.warning) console.error(`\n${'!'.repeat(100)}\n${plan.warning}\n${'!'.repeat(100)}\n`);
  // wrangler runs the per-environment build command (the same preflight) again; it is cheap and passes.
  const r = spawnSync('npx', ['wrangler', 'deploy', ...plan.args], { stdio: 'inherit' });
  if (r.status === 0 && faithnet && !wranglerArgs.includes('--dry-run')) {
    for (let attempt = 1; ; attempt++) {
      try { await verifyFaithnetStudio(); console.log('Studio verified on the deployed Fairy Shimmers agent.'); break; }
      catch (e) {
        if (attempt === 3) { console.error('Worker published. Studio verification failed:', (e as Error).message); process.exit(1); }
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    }
  }
  process.exit(r.status ?? 1);
}
