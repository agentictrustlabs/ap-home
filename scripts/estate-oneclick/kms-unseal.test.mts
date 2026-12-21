import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsUnseal } from './kms.mts';

test('egress opens when a key the step creates is missing — the home gate included', () => {
  const st = { tenant: true, callers: [], keys: { 'e-relay': 'a', 'e-interactions-session': 'b' } };
  assert.equal(needsUnseal(st, 'e'), false, 'the default pair exists');
  assert.equal(needsUnseal(st, 'e', ['home-gate']), true, 'fr-estate-7: the home-gate key is missing, so creating it must unseal');
  assert.equal(needsUnseal({ ...st, keys: { ...st.keys, 'e-home-gate': 'c' } }, 'e', ['home-gate']), false);
  assert.equal(needsUnseal({ ...st, tenant: false }, 'e', ['home-gate']), true);
});
