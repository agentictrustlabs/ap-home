// The standing wire's asset comes from the same record as its enforcers. Run: pnpm exec tsx --test scripts/standing-wire-asset.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { standingWireAsset, GENERATION1_FAITHCHAIN_MOCK_USDC } from './lib/standing-wire-asset.mts';

// The REAL pinned generation-4 records (the files `--deployment-file` is given in the runbooks).
const record = (chain: string) => JSON.parse(readFileSync(`node_modules/@agenticprimitives/contracts/deployments-${chain}.json`, 'utf8')) as Record<string, unknown>;

test('a deployment file without --asset gives THAT record\'s mockUsdc (faithchain gen 4), never generation 1\'s', () => {
  const r = standingWireAsset({ deployment: record('faithchain'), deploymentFile: 'deployments-faithchain.json' });
  assert.deepEqual(r, { ok: true, asset: '0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89', from: 'deployment' });
  assert.notEqual(r.ok && r.asset.toLowerCase(), GENERATION1_FAITHCHAIN_MOCK_USDC.toLowerCase());
  const h = standingWireAsset({ deployment: record('hopechain') });
  assert.equal(h.ok && h.asset, record('hopechain').mockUsdc);
});

test('NEGATIVE TWIN: a deployment file that names no mockUsdc is refused, not defaulted', () => {
  const { mockUsdc: _drop, ...rest } = record('faithchain'); void _drop;
  const r = standingWireAsset({ deployment: rest, deploymentFile: 'x.json' });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.error : '', /names no mockUsdc/);
  const empty = standingWireAsset({ deployment: { ...rest, mockUsdc: '' } });
  assert.equal(empty.ok, false);
});

test('an explicit --asset wins and is checked; no record keeps the built-in generation-1 set coherent', () => {
  assert.deepEqual(standingWireAsset({ flag: '0x9e24f6d81e801dFceFA9DC15475A411727DCA5Ca', deployment: record('faithchain') }), { ok: true, asset: '0x9e24f6d81e801dFceFA9DC15475A411727DCA5Ca', from: 'flag' });
  assert.equal(standingWireAsset({ flag: 'usdc' }).ok, false);
  assert.deepEqual(standingWireAsset({}), { ok: true, asset: GENERATION1_FAITHCHAIN_MOCK_USDC, from: 'built-in' });
});
