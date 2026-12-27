import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRule, parseServicesArgs, servicesChange } from './estate-services-change.mts';

test('a rule reads as ap-studio writes it', () => {
  assert.deepEqual(parseRule('demo-person:20:naming'), { id: 'demo-person', badge: 'demo-person', limit: '20', kinds: ['naming'] });
  assert.deepEqual(parseRule('email-verified:100').kinds, []);
  assert.throws(() => parseRule('demo-person'), /worth in APrim/);
  assert.throws(() => parseRule('Demo:1'), /badge id/);
});

test('the options need an estate and something to change', () => {
  assert.throws(() => parseServicesArgs(['--rule', 'demo-person:20']), /--estate/);
  assert.throws(() => parseServicesArgs(['--estate', 'fr-estate-7']), /nothing to change/);
  const o = parseServicesArgs(['--estate', 'fr-estate-7', '--rule', 'demo-person:20:naming', '--limit', '100', '--run']);
  assert.equal(o.run, true); assert.equal(o.limit, '100'); assert.equal(o.rules!.length, 1);
});

const current = JSON.stringify({ federation: { coin: { chainId: 1 } }, credits: { estateName: 'x', treasury: '0xabc', dailyCap: '1000', rules: [] } });
test('the Home keeps everything but what is changed', () => {
  const c = servicesChange({ currentJson: current, declared: undefined, opts: parseServicesArgs(['--estate', 'e', '--rule', 'demo-person:20:naming', '--limit', '100']) });
  const doc = JSON.parse(c.json);
  assert.deepEqual(doc.federation, { coin: { chainId: 1 } });
  assert.equal(doc.credits.treasury, '0xabc'); assert.equal(doc.credits.dailyCap, '1000');
  assert.equal(doc.credits.rules[0].id, 'demo-person');
  assert.equal(c.rulesChanged, true); assert.equal(c.declChanged, true);
  assert.deepEqual(c.declared, { rules: doc.credits.rules, limit: '100' });
  assert.equal(c.limit, 100_000_000n); assert.equal(c.dailyCap, null);
});

test('a limit alone leaves the rules and the Home as they are', () => {
  const c = servicesChange({ currentJson: current, declared: { limit: '50', rules: [] }, opts: parseServicesArgs(['--estate', 'e', '--limit', '100']) });
  assert.equal(c.rulesChanged, false); assert.equal(c.declChanged, true);
});
