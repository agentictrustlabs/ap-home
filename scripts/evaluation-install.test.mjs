import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkLock, checkManifest, checkResolution } from './check-evaluation-install.mjs';

const name = '@agenticprimitives/evaluation';
const lock = readFileSync('pnpm-lock.yaml', 'utf8').replaceAll('\r\n', '\n');
const kit = JSON.parse(readFileSync('agentic.lock.json', 'utf8')).packages['@agenticprimitives/devkit'];

test('only the deletion override and optional devkit peer metadata are allowed', () => {
  checkLock(lock, kit);
  const peer = "      '" + name + "':\n        optional: true";
  assert.throws(() => checkLock(lock.replace(peer, peer.replace('true', 'false')), kit));
  assert.throws(() => checkLock(lock, 'other-kit'));
  for (const version of ['0.0.0-alpha.13', '0.0.0-alpha.13.review.fixture']) {
    for (const section of ['importers', 'packages', 'snapshots']) {
      assert.throws(() => checkLock(lock + '\n' + section + ":\n  '" + name + '@' + version + "': {}\n", kit));
    }
    assert.throws(() => checkManifest({ packages: { [name]: version } }));
    assert.throws(() => checkManifest({ pnpm: { overrides: { tool: 'npm:' + name + '@' + version } } }));
  }
});

test('a stale evaluator visible to the CLI fails even when its exports are empty', t => {
  const root = mkdtempSync(join(tmpdir(), 'peer-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'package.json');
  writeFileSync(file, '{}');
  const local = join(root, 'node_modules', name);
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, 'package.json'), '{"exports":{}}');
  assert.throws(() => checkResolution(file), /visible/);
});

test('the published conformance dependency must be removed from both lock and manifest', () => {
  const removal = '@agenticprimitives/provenance-node>' + name;
  const row = "  '" + removal + "': '-'";
  const root = value => ({ pnpm: { overrides: { [removal]: value } } });
  checkManifest(root('-'), true);
  for (const bad of ['0.0.0-alpha.13', 'npm:' + name, '0.0.0-alpha.13.review.x', '']) {
    assert.throws(() => checkManifest(root(bad), true));
    assert.throws(() => checkLock(lock.replace(row, row.replace("'-'", "'" + bad + "'")), kit));
  }
  assert.throws(() => checkLock(lock.replace(row, ''), kit));
});
