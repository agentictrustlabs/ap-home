// No live parameters. Only a local directory of compiled generation 5 artifacts is accepted.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const artifacts = process.argv[2];
if (process.argv.length !== 3 || !artifacts || !existsSync(join(artifacts, 'AgentAccount.sol', 'AgentAccount.json'))) {
  throw new Error('Usage: pnpm test:demo-recovery <path to the generation 5 contracts out directory>');
}
const out = resolve(artifacts);
for (const [name, file] of [
  ['home', 'server/connect/demo-recovery-browser.test.ts'],
  ['agent-runtime', 'test/oidc-recovery-anvil.test.ts'],
]) {
  const result = spawnSync('pnpm', ['--filter', '@ap-home/' + name, 'exec', 'vitest', 'run', file], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, COREPACK_HOME: process.env.COREPACK_HOME,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, CI: '1', NO_COLOR: '1', npm_config_offline: 'true',
      DEMO_RECOVERY_FORGE_OUT: out, OIDC_DRILL_FORGE_OUT: out },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
