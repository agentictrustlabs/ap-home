// Spec 441 W6 — the estate runtime's caller holds no RAW_32_BYTE_DIGEST and no EIP7702_AUTHORIZATION, and a runtime
// bound before that is narrowed IN PLACE by the key-vault step (same caller, same token), once, and only on a fact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commands, ensureRuntimeGrant, runtimeGrant, RUNTIME_FORBIDDEN_PURPOSES, type KmsState } from './kms.mts';
import { loadTown } from './town.mts';

const town = loadTown('faithchain');
const k = town.kms;
const ID = 'fr-estate-9';
const CALLER = '0198f0aa-0000-7000-8000-00000000abcd';
const OLD = 'EIP712,ERC4337_USER_OPERATION,EIP7702_AUTHORIZATION,PERSONAL_SIGN_DIGEST,RAW_32_BYTE_DIGEST,EIP155_TRANSACTION'.split(',');
const st = (signingPurposes: string[] | null): KmsState => ({ tenant: true, callers: [`${ID}-vault`, `${ID}-runtime`], keys: {}, runtime: { callerId: CALLER, signingPurposes } });

test('the town grants its runtime only named purposes, none forbidden', () => {
  const list = k.runtimeSigningPurposes.split(',');
  for (const p of RUNTIME_FORBIDDEN_PURPOSES) assert.ok(!list.includes(p), `${p} is not granted`);
  assert.ok(!list.includes('*'), 'a wildcard would enable EIP7702_AUTHORIZATION');
  assert.deepEqual([...list].sort(), ['EIP155_TRANSACTION', 'EIP712', 'ERC4337_USER_OPERATION', 'PERSONAL_SIGN_DIGEST']);
  assert.match(commands(k, ID).bindRuntime, /--signing-purposes EIP712,ERC4337_USER_OPERATION,PERSONAL_SIGN_DIGEST,EIP155_TRANSACTION /);
});

test('a runtime bound with the old list is stale; the town list (any order) is current; no fact is no guess', () => {
  assert.equal(runtimeGrant(st(OLD), k), 'stale');
  assert.equal(runtimeGrant(st(['PERSONAL_SIGN_DIGEST', 'EIP155_TRANSACTION', 'EIP712', 'ERC4337_USER_OPERATION']), k), 'current');
  assert.equal(runtimeGrant(st(null), k), 'unknown', 'an older key service does not report purposes: nothing is re-bound on a guess');
  assert.equal(runtimeGrant({ tenant: true, callers: [], keys: {}, runtime: null }, k), 'unbound');
});

test('a town list that names a forbidden purpose is refused, not applied', () => {
  assert.throws(() => runtimeGrant(st(OLD), { ...k, runtimeSigningPurposes: OLD.join(',') }), /EIP7702_AUTHORIZATION, RAW_32_BYTE_DIGEST/);
  assert.throws(() => runtimeGrant(st(OLD), { ...k, runtimeSigningPurposes: '*' }), /\*/);
});

test('ensureRuntimeGrant re-binds the stale caller in place once, and then finds it current', () => {
  let purposes: string[] | null = OLD;
  const ran: string[] = [];
  const run = (script: string) => {
    ran.push(script);
    if (script.includes(' status ')) return `KMS ${JSON.stringify(st(purposes))}\n`;
    if (script.includes('apply-caller-profile')) { purposes = k.runtimeSigningPurposes.split(','); return '{}'; }
    throw new Error(`unexpected: ${script}`);
  };
  assert.equal(ensureRuntimeGrant(run, k, ID), 'rebound');
  const rebind = ran.filter((s) => s.includes('apply-caller-profile'));
  assert.equal(rebind.length, 1);
  assert.match(rebind[0]!, new RegExp(`--tenant-id ${ID} --caller-id ${CALLER} --profile estate-runtime --signing-purposes ${k.runtimeSigningPurposes} `));
  assert.equal(ensureRuntimeGrant(run, k, ID), 'current', 'idempotent');
  assert.equal(ran.filter((s) => s.includes('apply-caller-profile')).length, 1);
});

test('the status line names the runtime caller and the purposes it holds', () => {
  assert.match(commands(k, ID).status, /"signingPurposes": r\[0\]\.get\("signingPurposes"\)/);
  assert.throws(() => commands(k, ID).rebindRuntime('not-a-uuid'), /not a caller id/);
});
