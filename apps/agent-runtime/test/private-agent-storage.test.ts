import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { toHex } from 'viem';
import { displayName, fixture } from './private-agent-storage-fixture.js';
const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

it('reconstructs the owner, text and recipient independently and releases only one approved value', async t => {
  const db = new DatabaseSync(':memory:'); t.onTestFinished(() => db.close());
  const { issue, resource, state } = fixture(db);
  const { member, q, read } = await issue();
  expect(JSON.stringify(await member({ action: 'summary' }))).not.toContain(displayName);
  for (const invalid of [{ actor: q.owner }, { owner: q.actor }, { grant: random() }, { expires: q.expires + 1 }, { field: 'email' }])
    expect(await resource.displayName({ ...q, ...invalid })).toBeNull();
  for (const field of ['signature', 'displayName', 'entitlement', 'salt']) {
    state.tamper = field;
    expect(await resource.displayName(q)).toBeNull();
  }
  state.tamper = '';
  state.deployed = true;
  expect(await resource.displayName(q)).toBeNull();
  state.deployed = false;
  const results = await Promise.all([read(), read()]);
  expect(results.filter(Boolean)).toEqual([{ action: 'read', displayName }]);
  expect(await resource.displayName(q)).toBeNull();
  expect(await read()).toBeNull();
});

it('refuses withdrawal during verification, frozen enrollment and stale consent', async t => {
  const db = new DatabaseSync(':memory:'); t.onTestFinished(() => db.close());
  const { issue, resource, state } = fixture(db);
  const { q } = await issue();
  state.interrupt = () => {
    state.interrupt = undefined;
    db.prepare('UPDATE private_agent_grants SET withdrawn=1 WHERE id=?').run(q.grant);
  };
  expect(await resource.displayName(q)).toBeNull();
  expect(state.interrupt).toBeUndefined();
  const fresh = await issue();
  state.offset = 900;
  expect(await resource.displayName(fresh.q)).toBeNull();
  state.offset = 0;
  db.exec('UPDATE private_agent_pins SET frozen=1');
  expect(await resource.displayName(fresh.q)).toBeNull();
});
