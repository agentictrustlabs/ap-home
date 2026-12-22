import assert from 'node:assert/strict';
import test from 'node:test';
import { unsafeInstall } from './install-policy.mjs';

test('workflows, hosted builds and generated starters must freeze resolution and disable scripts', () => {
  for (const command of [
    'run: pnpm install --ignore-scripts --frozen-lockfile',
    'cd ../.. && npx -y pnpm@9.15.0 install --frozen-lockfile --ignore-scripts',
    "sh('pnpm install --frozen-lockfile --ignore-scripts --silent');",
    'pnpm exec tsx --test scripts/check.test.mts',
  ]) assert.equal(unsafeInstall(command), false, command);
});

test('a directory change, alias, explicit override or comment cannot waive the install checks', () => {
  for (const command of [
    'pnpm install',
    'cd ap-town && pnpm install --no-frozen-lockfile --ignore-scripts',
    'pnpm i --ignore-scripts # --frozen-lockfile',
    'pnpm --offline install --frozen-lockfile',
    'pnpm install --ignore-scripts && echo --frozen-lockfile',
    'npx -y pnpm@9.15.0 install --ignore-scripts --frozen-lockfile=false',
    'pnpm install --frozen-lockfile --ignore-scripts --ignore-scripts=false',
    'pnpm install --frozen-lockfile --ignore-scripts --lockfile=false',
  ]) assert.equal(unsafeInstall(command), true, command);
});

test('only a missing first-use starter lock can be resolved separately', () => {
  const file = 'scripts/verify-devkit-starter.mts';
  const line = "if (!existsSync(join(dir, 'pnpm-lock.yaml'))) sh('pnpm install --lockfile-only --ignore-scripts');";
  assert.equal(unsafeInstall(line, file), false);
  assert.equal(unsafeInstall(line, '.github/workflows/ci.yml'), true);
  assert.equal(unsafeInstall(line.replace('--ignore-scripts', ''), file), true);
  assert.equal(unsafeInstall("sh('pnpm install --lockfile-only --ignore-scripts');", file), true);
});
