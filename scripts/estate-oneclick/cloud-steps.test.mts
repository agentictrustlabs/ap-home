// The build's Cloudflare steps run their commands beside each other. A dry run runs them one after another, in the
// order they are given: what it records, and what it writes, is what it always was.
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { TOML_PATHS } from './env-blocks.mts';

test('cloud-resources makes each database, namespace, bucket and queue once, in order, and fills their ids in', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'estate-cloud-steps-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const id = 'preview', agent = '0x' + 'a'.repeat(40);
  const files = new Map([
    ['request.json', JSON.stringify({ id, name: 'Preview', requestId: 'req_preview', requestedBy: agent, ownerKey: { kty: 'RSA', n: 'test', e: 'AQAB' } })],
    ['town.json', JSON.stringify({ ...JSON.parse(readFileSync('scripts/estate-oneclick/towns/faithchain.json', 'utf8')), deployment: {} })],
    [`estates/${id}.estate.json`, JSON.stringify({ agents: { interactions: agent } })],
    [`.estate-oneclick-${id}.json`, JSON.stringify({ done: ['workers-config'], notes: [], operatorNotes: [] })],
  ]);
  for (const path of Object.values(TOML_PATHS)) files.set(path, `[env.${id}]\nname = "preview"\n[env.${id}.vars]\n`);
  files.set(TOML_PATHS.vault, `[env.${id}]\nname = "${id}-vault"\n[[env.${id}.d1_databases]]\nbinding = "DB"\ndatabase_name = "${id}-vault-db"\ndatabase_id = "__D1_VAULT__"\n`
    + `[[env.${id}.kv_namespaces]]\nbinding = "NONCES"\nid = "__KV_NONCES__"\n[[env.${id}.r2_buckets]]\nbinding = "ARCHIVE"\nbucket_name = "${id}-vault-audit-archive"\n`
    + `[[env.${id}.queues.producers]]\nbinding = "Q"\nqueue = "audit-${id}"\n`);
  for (const [path, text] of files) { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text); }
  const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('scripts/estate-oneclick/run.mts'), '--request', 'request.json', '--only', 'cloud-resources', '--dry-run'],
    { cwd, encoding: 'utf8', env: { TOWN_PROFILE_FILE: 'town.json' } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const ran = r.stdout.split('\n').filter((l) => / wrangler /.test(l)).map((l) => l.trim().replace(/^.*wrangler /, ''));
  assert.deepEqual(ran.map((l) => l.split(' ').slice(0, 3).join(' ')), ['d1 create preview-vault-db', 'kv namespace create', 'r2 bucket create', 'r2 bucket lock', 'queues create audit-preview']);
  const vault = readFileSync(join(cwd, TOML_PATHS.vault), 'utf8');
  assert.doesNotMatch(vault, /__D1_|__KV_/);
  assert.match(vault, /database_id = "[0-9a-f-]{36}"/);
});
