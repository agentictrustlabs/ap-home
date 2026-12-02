// Deploy guard for the hand-run Worker deploys (audit P7-4): refuse to deploy a tree that is not exactly
// origin/master or that has uncommitted changes. The config is in the file, so a stale or edited file IS a stale or
// edited deployment (2026-10-13: a stale tree put a retired executor back into production).
//
//   pnpm --filter @ap-home/vault run deploy -- --env faithnet     (each app's `deploy` script runs this first)
//
// Development estate / deliberate exception: AP_DEPLOY_OVERRIDE="<reason>" — the reason is printed and the deploy
// proceeds. It cannot stop a bare `wrangler deploy` typed by hand; that is why the apps' deploy scripts route here.
import { execFileSync } from 'node:child_process';

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const override = process.env.AP_DEPLOY_OVERRIDE?.trim();
const problems = [];
try {
  git('fetch', '-q', 'origin', 'master');
  const head = git('rev-parse', 'HEAD'), master = git('rev-parse', 'origin/master');
  if (head !== master) problems.push(`HEAD ${head.slice(0, 9)} is not origin/master ${master.slice(0, 9)}`);
  if (git('status', '--porcelain')) problems.push('the working tree has uncommitted or untracked changes');
} catch (e) {
  problems.push(`could not read git state (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
}
if (problems.length === 0) process.exit(0);
if (override) {
  console.warn(`deploy guard OVERRIDDEN (${override}): ${problems.join('; ')}`);
  process.exit(0);
}
console.error(`refusing to deploy: ${problems.join('; ')}.\nDeploy from a clean tree at origin/master. For a development estate or a deliberate exception: AP_DEPLOY_OVERRIDE="<why>" pnpm run deploy …`);
process.exit(1);
