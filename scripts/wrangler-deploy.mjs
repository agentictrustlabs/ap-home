// `wrangler deploy` for ONE declared environment, never the top-level config (test-one rehearsal, 2026-12-02: `pnpm
// --filter @ap-home/vault run deploy -- --env test-one` ran `wrangler deploy "--" "--env" "test-one"`; wrangler ignores
// every flag after `--`, so the TOP-LEVEL config deployed as a new Worker named `demo-mcp`).
//
//   apps/<vault|edge|home-mcp>/package.json  "deploy": "node ../../scripts/guard-deploy.mjs && node ../../scripts/wrangler-deploy.mjs"
//   pnpm --filter @ap-home/vault run deploy -- --env faithnet      (the `--` is dropped here)
//
// Refuses — before wrangler runs — when no `--env <id>` is given, when the env is empty, or when `[env.<id>]` is not
// declared in this app's wrangler.toml. Every other argument is passed through to `wrangler deploy`.
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { basename } from 'node:path';
import { checkWorkerDeployment } from './worker-preflight.mjs';

/** The deploy plan for argv (without node + script): `{ env, args }`, or `{ error }`. Pure, for tests. */
export function planDeploy(argv, toml) {
  const args = argv.filter((a) => a !== '--');
  let env = null; let envCount = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--env' || a === '-e') { env = args[i + 1] ?? ''; envCount++; i++; }
    else if (a.startsWith('--env=')) { env = a.slice(6); envCount++; }
  }
  if (envCount === 0) return { error: 'no --env <id>: a deploy names the estate it is for (a bare `wrangler deploy` here would deploy the top-level config as a separate Worker)' };
  if (envCount > 1) return { error: '--env given more than once' };
  if (!env || !/^[A-Za-z0-9_-]+$/.test(env)) return { error: `--env ${JSON.stringify(env)} is not an environment name` };
  if (!new RegExp(`^\\[env\\.${env}[\\].]`, 'm').test(toml)) return { error: `[env.${env}] is not declared in this app's wrangler.toml` };
  return { env, args };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!existsSync('wrangler.toml')) { console.error('wrangler-deploy: run from an app folder (no wrangler.toml here)'); process.exit(2); }
  const plan = planDeploy(process.argv.slice(2), readFileSync('wrangler.toml', 'utf8'));
  if (plan.error) { console.error(`refusing to deploy: ${plan.error}`); process.exit(2); }
  checkWorkerDeployment(basename(process.cwd()), plan.env, plan.args);
  console.log(`wrangler deploy --env ${plan.env}`);
  const r = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', ...plan.args], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
