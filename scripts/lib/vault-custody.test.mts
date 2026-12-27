import { test } from 'node:test';
import assert from 'node:assert/strict';
import { custodyAction, retireLocalKeys, ESTATE_AGENT_SALTS } from './vault-custody.mts';

const A = `0x${'ab'.repeat(20)}` as const;
const c = (o: Partial<{ deployed: boolean; vault: boolean; local: boolean }>) => ({ role: 'treasury', agent: A, deployed: true, vault: false, local: false, ...o });

test('every estate agent salt is covered, 0 through 4', () => {
  assert.deepEqual(ESTATE_AGENT_SALTS.map((s) => s.salt), [0n, 1n, 2n, 3n, 4n]);
});

test('custody actions', () => {
  assert.equal(custodyAction(c({ deployed: false })), null, 'not deployed: nothing');
  assert.equal(custodyAction(c({ vault: true })), null, 'the vault key alone: done');
  assert.deepEqual(custodyAction(c({ local: true })), { agent: A, role: 'treasury', add: true, remove: true }, 'local only: rotate');
  assert.deepEqual(custodyAction(c({ local: true, vault: true })), { agent: A, role: 'treasury', add: false, remove: true }, 'both: drop the local');
  assert.throws(() => custodyAction(c({})), /neither the local key nor the vault key/, 'someone else holds it: stop');
});

test('retiring the local keys removes exactly the two key lines and says where custody went', () => {
  const file = "ESTATE=x\nRPC_URL=https://r\nA2A_MASTER_PRIVATE_KEY=0x11\nA2A_INTERACTIONS_SESSION_PRIVATE_KEY=0x22\nBROKER_KID=x-1\n";
  const out = retireLocalKeys(file, A, '2026-12-21T00:00:00Z');
  assert.ok(!/A2A_MASTER_PRIVATE_KEY=|A2A_INTERACTIONS_SESSION_PRIVATE_KEY=/.test(out));
  assert.ok(out.includes('ESTATE=x') && out.includes('RPC_URL=https://r') && out.includes('BROKER_KID=x-1'));
  assert.ok(out.includes(`custodied by the key vault's interactions key ${A}`));
});
