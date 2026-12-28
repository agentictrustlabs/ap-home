import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { toHex } from 'viem';
import { checkedPersonReply, personCommand, personProfileAccess, personProfileDigest,
  personProfileRequest, type PersonProfileRequest } from '@ap-home/shared/person-access';
import type { PersonProfileReply } from '@ap-home/shared/person-profile';
import { messageFor } from '../src/private-agent-ap1.js';
import { fixture } from './private-agent-storage-fixture.js';

const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const get = { op: 'record.get', recordType: 'impact-profile' } as const;
const put = { op: 'record.put', recordType: 'impact-profile', revision: 0,
  record: { v: 1, contact: { firstName: 'Alpha' } } } as const;
const status = { op: 'profile.status' } as const;
const off = { op: 'profile.disable' } as const;

async function station(t: { onTestFinished(f: () => void): void }) {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  const f = fixture(db);
  const profile = vi.fn(async (q: PersonProfileRequest): Promise<PersonProfileReply | null> => {
    personProfileRequest.parse(q);
    return q.command.op === 'record.get' ? { ok: true, revision: 0, record: null }
      : { ok: true, revision: q.command.revision + 1 };
  });
  f.vault.profile = profile;
  const user = await f.person(f.actor);
  async function review() {
    const result = await user.interact({ op: 'profile.prepare' });
    if (!result || !('op' in result) || result.op !== 'profile.prepare') throw Error('Review refused');
    const approve = { op: 'profile.enable', confirm: true, nonce: result.grant.nonce } as const;
    return { approve, grant: result.grant, digest: result.digest };
  }
  return { ...f, db, user, review, profile };
}

it('enforces the reviewed resource, service, session, subject and key before any profile read', async t => {
  const f = await station(t);
  const { interact } = f.user;
  expect(await interact(status)).toEqual({ ...status, enabled: false, expires: null });
  expect(await interact(get)).toBeNull();
  const { approve, grant, digest } = await f.review();
  expect(grant).toMatchObject({ owner: f.actor, method: 'email', operations: ['record.get','record.put'],
    noSubdelegation: true, resource: 'vault:impact-profile', kmsKeyRef: 'akcs:vault-kek:' + f.actor });
  expect(personProfileDigest(grant)).toBe(digest);
  expect(grant.expires - grant.created).toBeLessThanOrEqual(900);
  expect(JSON.stringify(grant)).not.toContain(f.user.input.session);
  const other = await f.person(f.actor);
  expect(await other.interact(approve)).toBeNull();
  expect(await f.gate.interact({ ...f.user.input, agent: f.owner, command: approve })).toBeNull();
  expect(await f.gate.interact({ ...f.user.input, iss: 'https://other.example', command: approve })).toBeNull();
  expect(await f.gate.interact({ ...f.user.input, chainId: 1, command: approve })).toBeNull();
  expect(await interact({ ...approve, nonce: random() })).toBeNull();
  expect(await interact(approve)).toEqual({ op: approve.op, enabled: true, expires: grant.expires });
  expect(await interact(approve)).toBeNull();
  expect(await other.interact(get)).toBeNull();
  expect(await interact(status)).toEqual({ ...status, enabled: true, expires: grant.expires });
  expect(await interact(get)).toEqual({ ok: true, revision: 0, record: null });
  expect(await interact(put)).toEqual({ ok: true, revision: 1 });
  expect(f.profile).toHaveBeenCalledTimes(2);
  const { authorization } = f.profile.mock.calls[0]![0];
  expect(authorization.grant).toEqual(grant);
  expect(JSON.stringify(f.db.prepare('SELECT * FROM private_agent_profiles').all())).not.toContain(authorization.wrapper);
  expect(await interact(off)).toEqual({ ...off, enabled: false, expires: null });
  expect(await interact(approve)).toBeNull();
  expect(await interact(get)).toBeNull();
  expect(f.profile).toHaveBeenCalledTimes(2);
});

it('retains a single approved review under replay, simultaneous confirmations and interruptions', async t => {
  const f = await station(t);
  const { interact } = f.user;
  const previous = await f.review(), current = await f.review();
  expect(await interact(previous.approve)).toBeNull();
  const answers = await Promise.all([interact(current.approve), interact(current.approve)]);
  expect(answers.filter(Boolean)).toHaveLength(1);
  expect(await interact({ op: 'profile.prepare' })).toBeNull();
  await interact(off);
  const pending = await f.review();
  await interact(off);
  expect(await interact(pending.approve)).toBeNull();
  const challenged = await f.review();
  f.state.interrupt = () => { f.state.interrupt = undefined; void interact(off); };
  expect(await interact(challenged.approve)).toBeNull();
  expect(await interact(get)).toBeNull();
  const { approve } = await f.review();
  expect(await interact(approve)).toMatchObject({ enabled: true });
  f.profile.mockImplementationOnce(async () => {
    await interact(off);
    return { ok: true, revision: 1, record: put.record };
  });
  expect(await interact(get)).toBeNull();
  expect(await interact(get)).toBeNull();
  expect(f.profile).toHaveBeenCalledTimes(1);
});

it('checks expiration, sign-out, deployment and sealed access on each use', async t => {
  const f = await station(t);
  const { interact } = f.user;
  let review = await f.review();
  f.state.offset = 60;
  expect(await interact(review.approve)).toBeNull();
  f.state.offset = 0;
  review = await f.review();
  expect(await interact(review.approve)).toMatchObject({ enabled: true });
  f.state.deployed = true;
  expect(await interact(get)).toBeNull();
  f.state.deployed = false;
  const [key, saved] = [...f.rows].find(([,row]) => 'wrapper' in row)!;
  const access = personProfileAccess.parse(saved);
  for (const fields of [{ nonce: random() }, { owner: f.owner }, { sessionId: random() }, { resource: 'vault:*' }]) {
    f.rows.set(key, { ...access, grant: { ...access.grant, ...fields } });
    expect(await interact(get)).toBeNull();
  }
  f.rows.set(key, saved);
  const original = f.service.verify;
  f.service.verify = async () => false;
  expect(await interact(get)).toBeNull();
  f.service.verify = original;
  f.state.offset = 900;
  expect(await interact(get)).toBeNull();
  f.state.offset = 0;
  expect(await f.user.act({ action: 'logout' })).toEqual({ action: 'logout' });
  expect(await interact(get)).toBeNull();
  expect(f.db.prepare('SELECT * FROM private_agent_profiles').all()).toEqual([]);
  expect(f.profile).not.toHaveBeenCalled();
});

it('keeps the email signing intent constrained and catches wrong replies and document commands', async t => {
  const f = await station(t);
  const { interact } = f.user;
  const { grant, approve, digest } = await f.review();
  const subject = { hash: random().slice(2), rotation: 0 };
  const intent = { kind: 'profile', agent: f.actor, grant } as const;
  expect(messageFor(subject, intent, grant.created)).toBe(digest);
  for (const patch of [{ method: 'passkey' }, { owner: f.owner }, { delegate: f.owner }, { chainId: 1 },
    { audience: 'other' }, { resource: 'vault:*' }, { operations: ['record.put'] }, { noSubdelegation: false },
    { kmsKeyRef: 'akcs:vault-kek:' + f.owner }, { expires: grant.created + 901 }]) {
    expect(() => messageFor(subject, { ...intent, grant: { ...grant, ...patch } } as typeof intent, grant.created)).toThrow();
  }
  expect(() => messageFor(subject, intent, grant.created + 60)).toThrow();
  expect(await interact({ ...approve, signature: random() })).toBeNull();
  expect(await interact(approve)).toBeNull();
  const id = crypto.randomUUID();
  const record = { id, title: 'Saved', body: 'A', revision: 0 };
  for (const invalid of [{ ...get, recordType: 'security.credentials' }, { ...get, owner: f.owner },
    { ...approve, confirm: false }, { op: 'personal.grant', command: { action: 'summary' } },
    { op: 'personal.record', command: { action: 'remove', kind: 'profile', id, revision: 1 } },
    { op: 'personal.record', command: { action: 'save', kind: 'profile', record } }])
    expect(personCommand.safeParse(invalid).success).toBe(false);
  expect(checkedPersonReply(get, { ok: true, revision: 1 })).toBeNull();
  expect(checkedPersonReply(put, { ok: true, revision: 2 })).toBeNull();
  expect(checkedPersonReply(approve, { op: 'profile.status', enabled: true, expires: grant.expires })).toBeNull();
  expect(checkedPersonReply({ op: 'profile.prepare' }, { op: 'profile.prepare', grant, digest: random() })).toBeNull();
  f.vault.personal = async () => ({ action: 'list', kind: 'profile', records: [] });
  expect(await interact({ op: 'personal.record', command: { action: 'list', kind: 'profile' } })).toEqual({
    op: 'personal.record', result: { action: 'list', kind: 'profile', records: [] },
  });
  await f.person(f.owner);
  const result = await interact({ op: 'personal.grant', command: { action: 'delegate', delegate: f.owner,
    displayName: 'Example', confirm: true } });
  expect(result).toMatchObject({ op: 'personal.grant', result: { action: 'delegate', record: { delegate: f.owner } } });
});
