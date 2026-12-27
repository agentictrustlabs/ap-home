import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitmentGroundMissing, readCommitmentGround } from './status-commitment-ground.mts';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const pins = { issuer: hex('9'), resolver: hex('8'), predicate: hex('c', 64) };
const chain = (s: { registered: boolean; active: boolean; governor?: boolean }) => {
  const asked: string[] = [];
  return { asked, read: async (i: { address: string; functionName: string; args?: readonly unknown[] }) => {
    asked.push(`${i.address === pins.resolver ? 'resolver' : 'ontology'}.${i.functionName}(${(i.args ?? []).join()})`);
    if (i.functionName === 'isRegistered') return s.registered;
    if (i.functionName === 'ONTOLOGY') return hex('2');
    if (i.functionName === 'isActive') return s.active;
    if (i.functionName === 'governor') { if (s.governor === false) throw Error('no such read'); return hex('6'); }
    throw Error('unexpected');
  } };
};

test('the ground is read from the resolver and the registry it is bound to, for this issuer and this predicate', async () => {
  const c = chain({ registered: true, active: true });
  const g = await readCommitmentGround(c.read as never, pins);
  assert.deepEqual(g, { agentRegistered: true, ontology: hex('2'), predicateActive: true, governor: hex('6') });
  assert.deepEqual(c.asked, [`resolver.isRegistered(${pins.issuer})`, 'resolver.ONTOLOGY()', `ontology.isActive(${pins.predicate})`, 'ontology.governor()']);
  assert.equal(commitmentGroundMissing(g, pins), null);
});

test('a predicate the town has not registered is said as the town operator’s act, with the governor when it can be read', async () => {
  const g = await readCommitmentGround(chain({ registered: true, active: false }).read as never, pins);
  const why = commitmentGroundMissing(g, pins)!;
  assert.match(why, /town has not registered the status predicate 0xc+ /);
  assert.match(why, new RegExp(`governor ${hex('6')} registers it`));
  assert.match(why, /town operator's act, not the estate's/);
  const unread = await readCommitmentGround(chain({ registered: true, active: false, governor: false }).read as never, pins);
  assert.equal(unread.governor, null);
  assert.match(commitmentGroundMissing(unread, pins)!, /The registry's governor registers it/);
});

test('an issuer agent with no profile is said first: the predicate is not what stops it', async () => {
  const g = await readCommitmentGround(chain({ registered: false, active: false }).read as never, pins);
  assert.match(commitmentGroundMissing(g, pins)!, /has no profile at the town's resolver/);
});

test('a resolver that names no registry stops the read', async () => {
  await assert.rejects(readCommitmentGround((async (i: { functionName: string }) => (i.functionName === 'ONTOLOGY' ? '0x' + '0'.repeat(40) : true)) as never, pins), /names no ontology registry/);
});
