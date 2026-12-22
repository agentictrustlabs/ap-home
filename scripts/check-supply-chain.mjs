// Holds the supply-chain fixes closed (audit P7-3, P7-4, P7-5). Fails on: an untracked lockfile, a non-frozen install,
// an unpinned fetch (`npx -y`), a workflow action not pinned to a full commit SHA, a workflow with no `permissions:`,
// a job-level continue-on-error on the ask-truth nightly. Run: pnpm check:supply-chain
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { unsafeInstall } from './install-policy.mjs';

const bad = [];
const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n');
if (!tracked.includes('pnpm-lock.yaml')) bad.push('pnpm-lock.yaml is not tracked (P7-3)');
if (/^pnpm-lock\.yaml$/m.test(readFileSync('.gitignore', 'utf8'))) bad.push('.gitignore ignores pnpm-lock.yaml (P7-3)');

const wf = readdirSync('.github/workflows').filter((f) => /\.ya?ml$/.test(f));
const files = [...wf.map((f) => `.github/workflows/${f}`), 'apps/home/vercel.json', 'scripts/set-estate-secrets.sh', 'scripts/export-vault-key-bindings.sh', 'scripts/estate-oneclick/run.mts', 'scripts/verify-devkit-starter.mts'];
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  text.split('\n').forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    if (/^\s*#/.test(line)) return;
    if (unsafeInstall(line, f)) bad.push(`${at} require pnpm install --frozen-lockfile --ignore-scripts`);
    if (/npx -y (?!pnpm@)|'-y', 'wrangler|wrangler@\d/.test(line)) bad.push(`${at} unpinned fetch at deploy time`);
    const m = /uses:\s*([^\s#]+)/.exec(line);
    if (m && !m[1].startsWith('./') && !/@[0-9a-f]{40}$/.test(m[1])) bad.push(`${at} action not pinned to a commit SHA: ${m[1]}`);
  });
  if (/\.ya?ml$/.test(f) && !/^permissions:/m.test(text) && !/^    permissions:/m.test(text)) bad.push(`${f} declares no permissions`);
}
const ask = readFileSync('.github/workflows/ask-truth-nightly.yml', 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
if (/continue-on-error/.test(ask)) bad.push('ask-truth-nightly has continue-on-error (P7-5)');
if (!/set -o pipefail/.test(ask)) bad.push('ask-truth-nightly step lacks pipefail (P7-5)');
if (/--filter @ap-home\/home\.\.\./.test(readFileSync('apps/home/vercel.json', 'utf8'))) bad.push('apps/home/vercel.json filters the install: next build type-checks files from apps/agent-runtime (needs a whole-workspace install)');
if (/exec wrangler deploy/.test(readFileSync('scripts/estate-new.mts', 'utf8'))) bad.push('scripts/estate-new.mts tells the operator to run wrangler deploy past the deploy guard');
if (!/overrideCovers/.test(readFileSync('scripts/guard-deploy.mjs', 'utf8'))) bad.push('guard-deploy accepts a bare AP_DEPLOY_OVERRIDE');
for (const g of ['scripts/guard-deploy.mjs']) if (!existsSync(g)) bad.push(`${g} missing`);

if (bad.length) { console.error(bad.map((b) => `✗ ${b}`).join('\n')); process.exit(1); }
console.log('supply chain: lockfile tracked, installs frozen, actions SHA-pinned, workflows least-privilege');
