// Deploy guard for the hand-run Worker deploys (audit P7-4): refuse to deploy a tree that is not exactly
// origin/master or that has uncommitted changes. The config is in the file, so a stale or edited file IS a stale or
// edited deployment (2026-10-13: a stale tree put a retired executor back into production).
//
//   pnpm --filter @ap-home/agent-runtime run deploy -- --env faithnet     (each app's `deploy` script runs this first)
//   vault / edge: cd apps/<app> && node ../../scripts/guard-deploy.mjs && pnpm exec wrangler deploy --env faithnet
//   (NOT `pnpm run deploy -- --env` for those two: their script ends in a bare `wrangler deploy`, pnpm forwards the `--`,
//   and wrangler ignores --env after it — the top-level config deploys as a new Worker. test-one rehearsal, 2026-12-02.)
//
// Development estate / deliberate exception: AP_DEPLOY_OVERRIDE="estate=<id> <reason>" or "<commit sha> <reason>" — the reason is printed and the deploy
// proceeds. It cannot stop a bare `wrangler deploy` typed by hand; that is why the apps' deploy scripts route here.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const override = process.env.AP_DEPLOY_OVERRIDE?.trim();
const problems = [];
// An override names what it overrides for, so an exported-once variable cannot quietly cover later deploys:
// the 7+ char commit being deployed, or `estate=<id>` where <id> is an [env.<id>] of the wrangler.toml here.
function overrideCovers(v) {
  try {
    const head = git('rev-parse', 'HEAD');
    for (const w of v.split(/[\s,;]+/)) if (/^[0-9a-f]{7,40}$/i.test(w) && head.startsWith(w.toLowerCase())) return true;
    const m = /(?:^|[\s,;])estate=([A-Za-z0-9_-]+)/.exec(v);
    return !!m && existsSync('wrangler.toml') && new RegExp(`^\\[env\\.${m[1]}[\\].]`, 'm').test(readFileSync('wrangler.toml', 'utf8'));
  } catch { return false; }
}
try {
  git('fetch', '-q', 'origin', 'master');
  const head = git('rev-parse', 'HEAD'), master = git('rev-parse', 'origin/master');
  if (head !== master) problems.push(`HEAD ${head.slice(0, 9)} is not origin/master ${master.slice(0, 9)}`);
  if (git('status', '--porcelain')) problems.push('the working tree has uncommitted or untracked changes');
} catch (e) {
  problems.push(`could not read git state (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
}
if (problems.length === 0) process.exit(0);
if (override && overrideCovers(override)) {
  console.warn(`deploy guard OVERRIDDEN (${override}): ${problems.join('; ')}`);
  process.exit(0);
}
console.error(`refusing to deploy: ${problems.join('; ')}.\nDeploy from a clean tree at origin/master. For a development estate or a deliberate exception: AP_DEPLOY_OVERRIDE="estate=<id> <why>" (an [env.<id>] of this app) or AP_DEPLOY_OVERRIDE="<commit sha> <why>" — the override must name what it covers.`);
process.exit(1);
