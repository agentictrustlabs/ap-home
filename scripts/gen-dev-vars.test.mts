import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'home-anvil-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['scripts/lib', 'apps/agent-runtime', 'apps/edge', 'apps/vault', 'apps/home', 'demo']) {
    mkdirSync(join(dir, folder), { recursive: true });
  }
  for (const file of ['gen-dev-vars.ts', 'lib/local-anvil.ts']) {
    copyFileSync(new URL(file, import.meta.url), join(dir, 'scripts', file));
  }
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const manifest = join(dir, 'chain.json');
  const addresses = Object.fromEntries(['agentAccountFactory', 'agentAccountImplementation', 'universalSignatureValidator', 'entryPoint', 'delegationManager', 'timestampEnforcer',
    'allowedTargetsEnforcer', 'allowedMethodsEnforcer', 'valueEnforcer'].map((name) => [name, '0x' + '1'.repeat(40)]));
  writeFileSync(manifest, JSON.stringify({ chainId: 31337, contractsGeneration: 5, ...addresses }));
  const paths = ['agent-runtime/.dev.vars', 'vault/.dev.vars', 'edge/.dev.vars', 'home/.env.local'].map((f) => join(dir, 'apps', f));
  const run = (extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath,
    ['--import', import.meta.resolve('tsx'), 'scripts/gen-dev-vars.ts'], {
      cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, ANVIL_DEPLOYMENTS_PATH: manifest, ...extra },
    });
  return { dir, manifest, paths, run, read: () => paths.map((file) => parseEnv(readFileSync(file, 'utf8'))) };
}

test('rejects nonlocal network, URLs, manifest and injected settings before any write', (t) => {
  const { paths, manifest, run } = fixture(t);
  for (const extra of [
    { DEPLOY_NETWORK: 'faithchain' }, { NODE_ENV: 'production' }, { CHAIN_ID: '34348' },
    { LOCAL_RPC_URL: 'https://127.0.0.1.example.org' }, { HOME_ORIGIN: 'https://localhost@outside.example' },
    { KV_REST_API_URL: 'http://not-local.example' }, { DEMO_MCP_URL: 'https://remote.example' },
    { KV_REST_API_TOKEN: 'x\nRPC_URL=https://remote.example' }, { ANVIL_DEPLOYMENTS_PATH: 'missing' },
  ]) {
    assert.equal(run(extra).status, 1);
    assert.equal(paths.some(existsSync), false);
  }
  writeFileSync(manifest, JSON.stringify({ chainId: 34348 }));
  assert.match(run().stderr, /chainId 31337/);
  assert.equal(paths.some(existsSync), false);
});

test('checks generation and authority before writing and keeps existing settings intact', (t) => {
  const { manifest, paths, run, read } = fixture(t);
  const record = JSON.parse(readFileSync(manifest, 'utf8'));
  for (const delta of [
    ...[undefined, '5', 1, 2, 3, 6].map(contractsGeneration => ({ contractsGeneration })),
    { deploymentEpoch: 'ep_0000000000000000' }, { agentAccountImplementation: '0x' + '0'.repeat(40) },
    { universalSignatureValidator: undefined },
  ]) {
    writeFileSync(manifest, JSON.stringify({ ...record, ...delta }));
    assert.equal(run().status, 1);
    assert.equal(paths.some(existsSync), false);
  }
  writeFileSync(manifest, JSON.stringify({ ...record, contractsGeneration: 4 }));
  assert.equal(run({ CONTRACTS_GENERATION: '5' }).status, 1);
  assert.equal(run().status, 0);
  const previous = read();
  for (const env of previous) assert.equal(env.CONTRACTS_GENERATION, '4');
  writeFileSync(manifest, JSON.stringify(record));
  assert.match(run().stderr, /Existing CONTRACTS_GENERATION differs/);
  assert.deepEqual(read(), previous);
});

test('refuses to mix existing remote credentials or public persona metadata with local settings', (t) => {
  const { dir, paths, run } = fixture(t);
  writeFileSync(paths[3]!, 'NEXT_PUBLIC_CHAIN_ID=34348\n');
  assert.match(run().stderr, /Existing NEXT_PUBLIC_CHAIN_ID differs/);
  assert.equal(readFileSync(paths[3]!, 'utf8'), 'NEXT_PUBLIC_CHAIN_ID=34348\n');
  rmSync(paths[3]!);
  writeFileSync(join(dir, 'demo/personas.local.json'), JSON.stringify({ example: { name: 'Fixture' } }));
  assert.match(run().stderr, /local Anvil persona roster/);
  assert.equal(paths.some(existsSync), false);
});

test('writes consistent private settings from a local file, keeps custom values and reuses generated keys', (t) => {
  const { paths, read, run } = fixture(t);
  writeFileSync(paths[0]!, 'AKCS_BASE_URL=http://localhost:8383\nRPC_URL=https://stale.example\n', { mode: 0o644 });
  writeFileSync(paths[3]!, 'GOOGLE_CLIENT_ID=local-id\n');
  const local = { LOCAL_RPC_URL: 'http://127.0.0.1:9876', HOME_ORIGIN: 'http://localhost:5373/' };
  const result = run(local);
  assert.equal(result.status, 0, result.stderr);
  const settings = read();
  for (const file of paths) assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const env of settings) assert.equal(env.RPC_URL, local.LOCAL_RPC_URL);
  for (const env of settings) assert.equal(env.CONTRACTS_GENERATION, '5');
  const [runtime, vault, edge, home] = settings;
  const config = JSON.parse(home!.NEXT_PUBLIC_CONTRACTS_JSON!);
  assert.equal(config.contractsGeneration, 5);
  assert.match(config.deploymentEpoch, /^ep_[a-f0-9]{16}$/);
  assert.equal(runtime!.AKCS_BASE_URL, 'http://localhost:8383');
  assert.equal(home!.GOOGLE_CLIENT_ID, 'local-id');
  assert.equal(home!.NEXT_PUBLIC_CHAIN_ID, '31337');
  assert.equal(home!.DEMO_PERSONAS_ENABLED, 'false');
  assert.equal(runtime!.A2A_MAC_SECRET, vault!.A2A_MAC_SECRET);
  assert.equal(edge!.GATEWAY_ASSERTION_SECRET, vault!.GATEWAY_ASSERTION_SECRET);
  assert.equal(runtime!.A2A_CUSTODY_BRIDGE_SECRET, home!.A2A_CUSTODY_BRIDGE_SECRET);
  assert.match(runtime!.A2A_CUSTODY_ROOT_KEY!, /^0x[a-f0-9]{64}$/);
  assert.equal(run(local).status, 0);
  assert.deepEqual(read(), settings);
});

test('removing the isolated roster clears previous demo credentials and switches', (t) => {
  const { dir, run, read } = fixture(t);
  const roster = join(dir, 'demo/personas.local.json');
  const example = { chainId: 31337, name: 'Fixture', sa: '0x' + '1'.repeat(40), eoaPrivateKey: '0x' + '2'.repeat(64) };
  writeFileSync(roster, JSON.stringify({ example }), { mode: 0o600 });
  assert.equal(run().status, 0);
  assert.equal(read()[3]!.DEMO_PERSONAS_ENABLED, 'true');
  const localFile = join(dir, 'apps/home/.env.local');
  writeFileSync(localFile, '\nDEMO_PERSONA_KEYS_STEWARD=stale\nDEMO_PERSONA_KEYS_EXTRA=stale\nDEMO_APPROVAL_STEWARD=stale\n', { flag: 'a' });
  rmSync(roster);
  assert.equal(run().status, 0);
  const home = read()[3]!;
  assert.equal(home.DEMO_PERSONAS_ENABLED, 'false');
  assert.equal(home.DEMO_PERSONA_SYSTEM_SIGNING, 'false');
  assert.equal(home.DEMO_PERSONA_KEYS, undefined);
  assert.equal(home.DEMO_SIGNER_SECRET, undefined);
  assert.equal(home.DEMO_PERSONA_KEYS_EXTRA, undefined);
  assert.equal(home.DEMO_PERSONA_KEYS_STEWARD, undefined);
  assert.equal(home.DEMO_APPROVAL_STEWARD, undefined);
});
