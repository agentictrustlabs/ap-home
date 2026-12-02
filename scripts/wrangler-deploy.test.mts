import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error — a plain .mjs module without types
import { planDeploy } from './wrangler-deploy.mjs';

const TOML = 'name = "demo-mcp"\n[vars]\nX = "1"\n[env.faithnet]\nname = "demo-mcp-faithnet"\n[env.test-one.vars]\nY = "2"\n';

test('the literal -- pnpm forwards is dropped, and --env reaches wrangler', () => {
  assert.deepEqual(planDeploy(['--', '--env', 'faithnet'], TOML), { env: 'faithnet', args: ['--env', 'faithnet'] });
  assert.deepEqual(planDeploy(['--env=faithnet', '--dry-run'], TOML), { env: 'faithnet', args: ['--env=faithnet', '--dry-run'] });
  assert.equal(planDeploy(['-e', 'test-one'], TOML).env, 'test-one'); // declared only through [env.test-one.vars]
});

test('no --env never falls through to the top-level config', () => {
  assert.match(planDeploy([], TOML).error, /no --env/);
  assert.match(planDeploy(['--'], TOML).error, /no --env/);
  assert.match(planDeploy(['--dry-run'], TOML).error, /no --env/);
});

test('an empty, repeated or undeclared env is refused', () => {
  assert.match(planDeploy(['--env', ''], TOML).error, /not an environment name/);
  assert.match(planDeploy(['--env'], TOML).error, /not an environment name/);
  assert.match(planDeploy(['--env', 'faithnet', '--env', 'test-one'], TOML).error, /more than once/);
  assert.match(planDeploy(['--env', 'faith'], TOML).error, /\[env\.faith\] is not declared/);
  assert.match(planDeploy(['--env', 'nowhere'], TOML).error, /not declared/);
});
