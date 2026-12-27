import test from 'node:test';
import assert from 'node:assert/strict';
import { FAITHNET_FIXTURE, mergeFixture } from './fixture.mts';

const faithnetAddresses = (): string[] => [
  FAITHNET_FIXTURE.treasuries.own, FAITHNET_FIXTURE.treasuries.ownOther, FAITHNET_FIXTURE.treasuries.payee,
  FAITHNET_FIXTURE.org.agent!, FAITHNET_FIXTURE.org.handle, FAITHNET_FIXTURE.workspace.agent!, FAITHNET_FIXTURE.workspace.handle,
  FAITHNET_FIXTURE.peerOrg!.agent!, FAITHNET_FIXTURE.team!.agent!, FAITHNET_FIXTURE.edge, FAITHNET_FIXTURE.homeMcp, FAITHNET_FIXTURE.a2a,
].map((s) => s.toLowerCase());

test('a file about another deployment inherits none of Faithnet\'s agents, treasuries, org or workspace', () => {
  const fx = mergeFixture({
    home: 'https://fr-estate-7-home.vercel.app', a2a: 'https://fr-estate-7-runtime.example',
    people: { steward: 'maya', member: 'samuel', member2: 'grace', outsider: 'daniel', payeeOwner: 'grace', invitee: 'samuel' },
    names: { maya: 'mayaxk157t.me' },
  });
  assert.equal(fx.treasuries.payee, undefined);
  assert.equal(fx.treasuries.own, undefined);
  assert.equal(fx.org, null);
  assert.equal(fx.workspace, null);
  assert.equal(fx.peerOrg, null);
  assert.equal(fx.team, null);
  assert.equal(fx.ministry, null);
  assert.equal(fx.forge, null);
  assert.deepEqual(fx.ambiguousWords, []);
  assert.equal(fx.people.steward, 'maya');
  const text = JSON.stringify(fx).toLowerCase();
  for (const a of faithnetAddresses()) assert.ok(!text.includes(a), `${a} leaked into another deployment's fixture`);
});

test('a role the other deployment names is kept; one it leaves out of a per-key block stays missing', () => {
  const fx = mergeFixture({ home: 'https://other.example', treasuries: { payee: '0x23452b03f5e51dda45b2a685c85e2bc8a0d2dbdf' }, people: { steward: 'maya' } });
  assert.deepEqual(fx.treasuries, { payee: '0x23452b03f5e51dda45b2a685c85e2bc8a0d2dbdf' });
  assert.equal(fx.people.payeeOwner, undefined);
});

test('Faithnet\'s own file (its home, or none) still overlays Faithnet\'s roster as before', () => {
  for (const home of [undefined, 'https://www.faithnet.me', 'https://www.faithnet.me/', 'https://faithnet.me']) {
    const fx = mergeFixture({ ...(home ? { home } : {}), people: { steward: 'bob' } });
    assert.equal(fx.people.steward, 'bob');
    assert.equal(fx.people.payeeOwner, FAITHNET_FIXTURE.people.payeeOwner);
    assert.equal(fx.treasuries.payee, FAITHNET_FIXTURE.treasuries.payee);
    assert.deepEqual(fx.org, FAITHNET_FIXTURE.org);
  }
});
