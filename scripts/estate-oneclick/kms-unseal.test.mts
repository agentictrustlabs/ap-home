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

test('a busy VM (another run-command) is waited out; any other error is not', async () => {
  const { retryWhileBusy } = await import('./kms.mts');
  let n = 0; const waits: number[] = [];
  const busy = Object.assign(new Error('Command failed: az vm run-command'), { stderr: 'ERROR: (Conflict) Run command extension execution is in progress. Please wait for completion before invoking a run command.' });
  const run = retryWhileBusy((x: string) => { if (++n < 3) throw busy; return `ok ${x}`; }, { waitMs: 7, sleep: (ms) => waits.push(ms) });
  assert.equal(run('a'), 'ok a'); assert.deepEqual(waits, [7, 7]);
  const other = retryWhileBusy(() => { throw new Error('no such tenant'); }, { sleep: () => assert.fail('must not wait') });
  assert.throws(() => other(), /no such tenant/);
  const forever = retryWhileBusy(() => { throw busy; }, { tries: 3, waitMs: 1, sleep: () => {} });
  assert.throws(() => forever(), /run-command/);
});
