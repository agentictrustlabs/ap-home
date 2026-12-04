// Unit twins for the M16 judge (verify-aims-audit-posture), over the shape the vault's /health returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeVaultPosture } from './lib/aims-posture-health.mts';

const good = { rows: 50, withPosture: 50, withObservations: 31, outsideRequest: 1, newestAt: '2026-12-04T00:00:00Z', keys: ['basis', 'chainId', 'o*.answer', 'o*.at', 'o*.block', 'o*.kind', 'observations', 'scope', 'source'] };
test('the posture shape the vault writes passes', () => assert.equal(judgeVaultPosture(good).ok, true));
test('TWIN: a vault that predates M16 (no summary) fails', () => assert.equal(judgeVaultPosture(undefined).ok, false));
test('TWIN: one row without posture fails', () => assert.equal(judgeVaultPosture({ ...good, withPosture: 49 }).ok, false));
test('TWIN: no row on a chain observation fails', () => assert.equal(judgeVaultPosture({ ...good, withObservations: 0 }).ok, false));
test('TWIN: observations that never name a block fail', () => assert.equal(judgeVaultPosture({ ...good, keys: good.keys.filter((k) => k !== 'o*.block') }).ok, false));
test('TWIN: a summary error fails', () => assert.equal(judgeVaultPosture({ rows: 0, error: 'no audit database bound' }).ok, false));
