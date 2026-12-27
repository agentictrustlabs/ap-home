// The estate agent's treasury and estate payments (spec 460 §0b′): arguments, and what --run does from what is on chain.
// Run: pnpm exec tsx --test scripts/estate-treasury.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Address, Hex } from 'viem';
import { DEFAULT_DAILY_CAP, EXIT, configFindings, estateIdFor, parseOptions, plan, type State } from './lib/estate-treasury.mts';

const T = '0x00000000000000000000000000000000000000aa' as Address;
const GATE = '0x00000000000000000000000000000000000000bb' as Address;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const ZERO32 = `0x${'0'.repeat(64)}` as Hex;
const opts = { gate: GATE, dailyCap: 1000_000000n, limit: 100000_000000n };

const fresh = (over: Partial<State> = {}): State => ({
  estateAgentDeployed: true, treasury: T, treasuryDeployed: false, profileRegistered: false, typedTreasury: false, edgeStatus: 0,
  payments: { balance: 0n, allowance: 0n, onChain: { treasury: ZERO, gate: ZERO, dailyCap: 0n, onlyKind: ZERO32 } },
  ...over,
});
const done = (): State => fresh({
  treasuryDeployed: true, profileRegistered: true, typedTreasury: true, edgeStatus: 3,
  payments: { balance: 5n, allowance: opts.limit, onChain: { treasury: T, gate: GATE, dailyCap: opts.dailyCap, onlyKind: ZERO32 } },
});

test('arguments: --check is the default, amounts are whole APrim, a gate is an address', () => {
  const o = parseOptions(['--estate', 'front-range-faith']);
  assert.equal(o.run, false);
  assert.equal(o.gate, null);
  assert.equal(o.dailyCap, 1000_000000n);
  assert.equal(o.limit, 100000_000000n);
  const r = parseOptions(['--estate', 'x1', '--gate', '0x00000000000000000000000000000000000000BB', '--daily-cap', '50', '--limit', '2.5', '--run', '--services-json', 's.json']);
  assert.deepEqual([r.run, r.gate, r.dailyCap, r.limit, r.servicesJsonFile], [true, GATE, 50_000000n, 2_500000n, 's.json']);
  assert.throws(() => parseOptions([]), /--estate/);
  assert.throws(() => parseOptions(['--estate', 'x1', '--gate', '0x12']), /--gate/);
  assert.throws(() => parseOptions(['--estate', 'x1', '--gate', ZERO]), /--gate/);
  assert.equal(parseOptions(['--estate', 'x1', '--limit', '0']).limit, 0n); // revokes
  assert.throws(() => parseOptions(['--estate', 'x1', '--daily-cap', 'lots']), /whole APrim/);
  assert.throws(() => parseOptions(['--estate', 'x1', '--check', '--run']), /exclusive/);
  assert.throws(() => parseOptions(['--estate', 'x1', '--yes']), /unknown argument/);
  assert.throws(() => parseOptions(['--estate', '--run']), /needs a value/);
});

test('the estate id is the treasury\'s own address, padded to 32 bytes', () => {
  assert.equal(estateIdFor(T), `0x${'0'.repeat(62)}aa`);
});

test('from nothing: the treasury, its type, the charteredUnder edge, then payments — in that order', () => {
  const p = plan(fresh(), opts);
  assert.ok(p.ok);
  assert.deepEqual(p.steps, ['deploy-treasury', 'register-profile', 'declare-treasury-type', 'propose-edge', 'confirm-edge', 'activate-edge', 'configure-payments', 'set-allowance']);
  assert.ok(p.notes.some((n) => /no APrim/.test(n)));
});

test('idempotent: everything already true is nothing to do', () => {
  const p = plan(done(), opts);
  assert.ok(p.ok);
  assert.deepEqual(p.steps, []);
  assert.deepEqual(p.notes, []);
});

test('a half-made edge resumes where it stopped; a revoked one is not redone', () => {
  const proposed = plan(fresh({ treasuryDeployed: true, profileRegistered: true, typedTreasury: true, edgeStatus: 1 }), { ...opts, gate: null });
  assert.ok(proposed.ok);
  assert.deepEqual(proposed.steps, ['confirm-edge', 'activate-edge']);
  const confirmed = plan(fresh({ treasuryDeployed: true, profileRegistered: true, typedTreasury: true, edgeStatus: 2 }), { ...opts, gate: null });
  assert.ok(confirmed.ok);
  assert.deepEqual(confirmed.steps, ['activate-edge']);
  const revoked = plan(fresh({ edgeStatus: 4 }), opts);
  assert.equal(revoked.ok, false);
  assert.equal(!revoked.ok && revoked.code, EXIT.failed);
});

test('without a gate, payments are left alone', () => {
  const p = plan({ ...done(), payments: null }, { ...opts, gate: null });
  assert.ok(p.ok);
  assert.deepEqual(p.steps, []);
  assert.ok(p.notes.some((n) => /no --gate/.test(n)));
});

test('the estate agent must exist first (exit 3)', () => {
  const p = plan(fresh({ estateAgentDeployed: false }), opts);
  assert.equal(p.ok, false);
  assert.equal(!p.ok && p.code, EXIT.notReady);
});

test('payments: configure only on a difference; the allowance only when it is not exactly --limit', () => {
  const base = done();
  const otherGate = plan({ ...base, payments: { ...base.payments!, onChain: { ...base.payments!.onChain, gate: T } } }, opts);
  assert.ok(otherGate.ok); assert.deepEqual(otherGate.steps, ['configure-payments']);
  const otherCap = plan(base, { ...opts, dailyCap: 5n });
  assert.ok(otherCap.ok); assert.deepEqual(otherCap.steps, ['configure-payments']);
  const onlyKind = plan({ ...base, payments: { ...base.payments!, onChain: { ...base.payments!.onChain, onlyKind: `0x${'11'.repeat(32)}` } } }, opts);
  assert.ok(onlyKind.ok); assert.deepEqual(onlyKind.steps, ['configure-payments']);
  const spent = plan({ ...base, payments: { ...base.payments!, allowance: 1n } }, opts);
  assert.ok(spent.ok); assert.deepEqual(spent.steps, ['set-allowance']);
  const mixedCase = plan({ ...base, payments: { ...base.payments!, onChain: { ...base.payments!.onChain, treasury: T.toUpperCase().replace('0X', '0x') as Address } } }, opts);
  assert.ok(mixedCase.ok); assert.deepEqual(mixedCase.steps, []);
});

test('--limit 0 revokes and --daily-cap 0 stops — the treasury\'s own off switch', () => {
  const p = plan(done(), { ...opts, limit: 0n, dailyCap: 0n });
  assert.ok(p.ok);
  assert.deepEqual(p.steps, ['configure-payments', 'set-allowance']);
  assert.ok(p.notes.some((n) => /revokes/.test(n)) && p.notes.some((n) => /stops all payments/.test(n)));
});

test('an estate id configured by another account is refused, not overwritten', () => {
  const base = done();
  const p = plan({ ...base, payments: { ...base.payments!, onChain: { ...base.payments!.onChain, treasury: GATE } } }, opts);
  assert.equal(p.ok, false);
  assert.match(!p.ok ? p.error : '', /configured by/);
});

test('a gate without the federation addresses is a usage error', () => {
  const p = plan({ ...fresh(), payments: null }, opts);
  assert.equal(p.ok, false);
  assert.equal(!p.ok && p.code, EXIT.usage);
});

test('the Home config is checked against this treasury and said, never silently fixed', () => {
  assert.deepEqual(configFindings({ treasury: T, estateId: estateIdFor(T) }, T), []);
  assert.match(configFindings(null, T)[0]!, /no `credits` block/);
  assert.match(configFindings({ treasury: null, estateId: estateIdFor(T) }, T)[0]!, /credits.treasury is not set/);
  assert.match(configFindings({ treasury: GATE, estateId: estateIdFor(T) }, T)[0]!, /not this estate agent's treasury/);
  assert.match(configFindings({ treasury: T, estateId: `0x${'ab'.repeat(32)}` }, T)[0]!, /remove it/);
});

test('the one-click build: amounts it was not given are left as they are on chain — a re-run never undoes the estate', () => {
  const asIs = { gate: GATE, dailyCap: null, limit: null };
  // First configuration: the default cap, and the allowance untouched (0: the estate pays nothing until it raises it).
  const first = plan(fresh(), asIs);
  assert.ok(first.ok);
  assert.ok(first.steps.includes('configure-payments') && !first.steps.includes('set-allowance'));
  assert.equal(first.dailyCap, DEFAULT_DAILY_CAP);
  assert.ok(first.notes.some((n) => /left as it is/.test(n)));
  // The estate later raised its cap to 50 and its allowance to 500: a re-run with nothing declared changes neither.
  const raised = done();
  raised.payments!.onChain.dailyCap = 50_000000n;
  raised.payments!.allowance = 500_000000n;
  const again = plan(raised, asIs);
  assert.ok(again.ok);
  assert.deepEqual(again.steps, []);
  assert.equal(again.dailyCap, 50_000000n);
  // A new gate is configured with the cap already on chain.
  const regate = plan(raised, { ...asIs, gate: '0x00000000000000000000000000000000000000cc' as Address });
  assert.ok(regate.ok && regate.steps.includes('configure-payments') && regate.dailyCap === 50_000000n);
});
