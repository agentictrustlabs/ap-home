import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDemoIsolation } from './check-demo-isolation.mts';

const addr = (digit: string) => '0x' + digit.repeat(40);
const person = {
  name: 'Fixture', sa: addr('1'), eoaAddress: addr('a'), saPerTracker: addr('b'),
  custodies: [{ name: 'Fixture Org', sa: addr('2') }],
};
const roster = { member: person };
const clerk = { chainId: 31337, address: addr('e') };
const review = {
  demoCustody: [
    { sa: addr('1'), custodians: [addr('3')] },
    { sa: addr('2'), custodians: [addr('3')] },
    { sa: addr('5'), custodians: [addr('6')] },
  ],
  otherDemoAddresses: [addr('7')],
  operatorClerk: clerk,
  observedClerk: { ...clerk, address: addr('E') },
  retiredClerks: [addr('8')],
  productionAuthorities: [addr('e'), addr('f')],
  productionDemosDisabled: true,
};

test('one custodian can control separate demo person and organization accounts', () => {
  assert.deepEqual(checkDemoIsolation(roster, review), {
    people: 1, organizations: 1, publicCustodians: 1, missingAccounts: 0, issues: [], ok: true,
  });
  const clash = { ...roster, another: { ...person, sa: addr('2'), custodies: [] } };
  assert.deepEqual(checkDemoIsolation(clash, review).issues, ['person-organization-overlap']);
  const tracker = { member: { ...person, saPerTracker: addr('2') } };
  assert.deepEqual(checkDemoIsolation(tracker, review).issues, ['person-organization-overlap']);
});

test('production roles exclude all demo accounts, aliases, additional accounts and current or former custodians', () => {
  for (const digit of ['1', '2', '3', '5', '6', '7', 'A', 'b']) {
    const productionAuthorities = [...review.productionAuthorities, addr(digit)];
    assert.deepEqual(checkDemoIsolation(roster, { ...review, productionAuthorities }).issues, ['demo-authority-in-production']);
  }
});

test('the current clerk must be independently confirmed on the right chain and retired signers excluded', () => {
  for (const observedClerk of [{ ...clerk, address: addr('8') }, { ...clerk, chainId: 1 }]) {
    assert.deepEqual(checkDemoIsolation(roster, { ...review, observedClerk }).issues, ['clerk-record-mismatch']);
  }
  const stale = { ...review, productionAuthorities: [addr('8')] };
  assert.deepEqual(checkDemoIsolation(roster, stale).issues, ['clerk-not-in-authority-inventory', 'retired-clerk-in-production']);
  const retired = { ...review, retiredClerks: [addr('E')] };
  assert.deepEqual(checkDemoIsolation(roster, retired).issues, ['retired-clerk-in-production']);
});

test('an incomplete, duplicate, or empty custody record or unconfirmed demo shutdown blocks release', () => {
  const [first] = review.demoCustody;
  const incomplete = checkDemoIsolation(roster, { ...review, demoCustody: [first] });
  assert.equal(incomplete.missingAccounts, 1);
  assert.deepEqual(incomplete.issues, ['incomplete-demo-custody']);
  for (const change of [
    { demoCustody: [...review.demoCustody, first] },
    { demoCustody: [...review.demoCustody, { sa: addr('c'), custodians: [] }] },
    { productionDemosDisabled: false },
    { productionDemosDisabled: 'true' },
  ]) assert.equal(checkDemoIsolation(roster, { ...review, ...change }).ok, false);
});

test('names cannot establish authority, malformed or extra review fields fail without disclosure', () => {
  for (const change of [
    { operatorClerk: { name: 'Fixture', chainId: clerk.chainId } },
    { observedClerk: { ...clerk, chainId: 0 } },
    { observedClerk: { ...clerk, address: addr('0') } },
    { otherDemoAddresses: ['unexpected data'] },
    { unexpected: 'unexpected data' },
  ]) {
    const result = checkDemoIsolation(roster, { ...review, ...change });
    assert.deepEqual(result.issues, ['invalid-keyless-inventory']);
    assert.doesNotMatch(JSON.stringify(result), /Fixture|unexpected|0x/);
  }
});

test('public-only CLI blocks release and never prints identities or malformed input', () => {
  const script = fileURLToPath(new URL('./check-demo-isolation.mts', import.meta.url));
  const run = (args: string[], input = '') => spawnSync(process.execPath, ['--import', 'tsx', script, ...args],
    { encoding: 'utf8', input, env: {} });
  const result = run([]);
  assert.equal(result.status, 1);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, false);
  assert.ok(summary.missingAccounts > 0);
  assert.deepEqual(summary.issues, ['operator-review-required']);
  assert.doesNotMatch(result.stdout, /0x/);
  const partial = run(['--review'], JSON.stringify(review));
  assert.equal(partial.status, 1);
  assert.ok(JSON.parse(partial.stdout).issues.includes('incomplete-demo-custody'));
  assert.doesNotMatch(partial.stdout, /0x/);
  const malformed = run(['--review'], 'never echo this');
  assert.equal(malformed.status, 2);
  assert.doesNotMatch(malformed.stderr + malformed.stdout, /never echo this/);
});
