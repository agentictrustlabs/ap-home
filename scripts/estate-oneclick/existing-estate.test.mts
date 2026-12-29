import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blockWorkerName, existingEstate, EXISTING_ESTATE_STEPS } from './existing-estate.mts';

const toml = (app: string) => readFileSync(`apps/${app}/wrangler.toml`, 'utf8');
const tomls = { runtime: toml('agent-runtime'), vault: toml('vault'), edge: toml('edge'), homeMcp: toml('home-mcp') };
const record = JSON.parse(readFileSync('estates/faithnet.estate.json', 'utf8'));
const input = { id: 'faithnet', town: 'faithchain', step: 'issuer', record, tomls, workersSubdomain: 'sub' };

test('an existing estate keeps its own names, tenant and contracts', () => {
  const e = existingEstate(input);
  assert.equal(e.names.runtime, 'demo-a2a-faithnet');
  assert.equal(e.names.vault, 'demo-mcp-faithnet');
  assert.equal(e.names.home, 'faithnet-home');
  assert.equal(e.tenant, 'faithnet');
  assert.equal(e.deployment, 'faithchain-5');
  assert.equal(e.hosts.vault, 'https://demo-mcp-faithnet.sub.workers.dev');
});
test('it never runs a step that makes an estate, and never without a step', () => {
  for (const step of [undefined, 'key-vault', 'home', 'stores', 'deploy', 'agents', 'names', 'town', 'chain-access']) assert.throws(() => existingEstate({ ...input, step }));
  assert.equal(EXISTING_ESTATE_STEPS.has('home'), false);
});
test('a record of another estate or town is refused, and so is a missing block', () => {
  assert.throws(() => existingEstate({ ...input, record: { ...record, id: 'other' } }));
  assert.throws(() => existingEstate({ ...input, town: 'elsewhere' }));
  assert.throws(() => existingEstate({ ...input, record: { ...record, kmsTenant: undefined } }));
  assert.throws(() => blockWorkerName('[env.a]\nworkers_dev = true\n[env.b]\nname = "b"', 'a'));
});
