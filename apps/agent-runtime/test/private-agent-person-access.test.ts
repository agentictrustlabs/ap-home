import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { toHex } from 'viem';
import { checkedPersonReply, personCommand, personProfileAccess, personProfileDigest,
  personProfileRequest, type PersonProfileRequest } from '@ap-home/shared/person-access';
import type { PersonProfileReply } from '@ap-home/shared/person-profile';
import { messageFor } from '../src/private-agent-ap1.js';
import { fixture, settings } from './private-agent-storage-fixture.js';

const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const get = { op: 'record.get', recordType: 'impact-profile' } as const;
const put = { op: 'record.put', recordType: 'impact-profile', revision: 0,
  record: { v: 1, contact: { firstName: 'Alpha' } } } as const;
const status = { op: 'profile.status' } as const;
const off = { op: 'profile.disable' } as const;
const open = { op: 'profile.open' } as const;
const manual = { ...status, enabled: false, expires: null, manual: true };

async function station(t: { onTestFinished(f: () => void): void }, method: 'email' | 'google' = 'email') {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  const f = fixture(db);
  const profile = vi.fn(async (q: PersonProfileRequest): Promise<PersonProfileReply | null> => {
    personProfileRequest.parse(q);
    return q.command.op === 'record.get' ? { ok: true, revision: 0, record: null }
      : { ok: true, revision: q.command.revision + 1 };
  });
  f.vault.profile = profile;
  const user = await f.person(f.actor, method);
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
    noSubdelegation: true, resources: ['vault:impact-profile', 'vault:content.catalog', 'vault:content.artifact.*', 'vault:memory.facts', 'vault:person.tasks', 'vault:person.addressbook', 'vault:playbook.drafts'], kmsKeyRef: 'akcs:vault-kek:' + f.actor });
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

it('checks expiration, sign-out and the enabled permission itself, and leaves deployment and the signature to the vault', async t => {
  const f = await station(t);
  const { interact } = f.user;
  let review = await f.review();
  f.state.offset = 60;
  expect(await interact(review.approve)).toBeNull();
  f.state.offset = 0;
  review = await f.review();
  expect(await interact(review.approve)).toMatchObject({ enabled: true });
  // A sealed permission that is not the one this gate enabled is refused before the vault is asked for a record.
  const [key, saved] = [...f.rows].find(([,row]) => 'wrapper' in row)!;
  const access = personProfileAccess.parse(saved);
  for (const fields of [{ nonce: random() }, { owner: f.owner }, { sessionId: random() }, { resources: ['vault:*'] }, { resources: ['vault:impact-profile'] }]) {
    f.rows.set(key, { ...access, grant: { ...access.grant, ...fields } });
    expect(await interact(get)).toBeNull();
  }
  f.rows.set(key, saved);
  expect(f.profile).not.toHaveBeenCalled();
  // Spec 472, one check: deployment, the signature and the permission's row are the vault's, on every request. The
  // gate hands it the permission it enabled and repeats nothing; what the vault refuses, the gate refuses.
  const verify = vi.spyOn(f.service, 'verify');
  f.state.deployed = true;
  expect(await interact(get)).toMatchObject({ ok: true });
  f.state.deployed = false;
  expect(verify).not.toHaveBeenCalled();
  expect(f.profile).toHaveBeenCalledTimes(1);
  expect(f.profile.mock.calls[0]![0]).toMatchObject({ owner: f.actor, enrollment: access.grant.enrollment, authorization: access, command: get });
  f.profile.mockImplementationOnce(async () => null);
  expect(await interact(get)).toBeNull();
  expect(f.profile).toHaveBeenCalledTimes(2);
  // What the gate holds itself is still checked here, first: the session's end and sign-out.
  f.state.offset = 900;
  expect(await interact(get)).toBeNull();
  f.state.offset = 0;
  expect(await f.user.act({ action: 'logout' })).toEqual({ action: 'logout' });
  expect(await interact(get)).toBeNull();
  expect(f.db.prepare('SELECT * FROM private_agent_profiles').all()).toEqual([]);
  expect(f.profile).toHaveBeenCalledTimes(2);
});

it('keeps the email signing intent constrained and catches wrong replies and document commands', async t => {
  const f = await station(t);
  const { interact } = f.user;
  const { grant, approve, digest } = await f.review();
  const subject = { hash: random().slice(2), rotation: 0 };
  const intent = { kind: 'profile', agent: f.actor, grant } as const;
  expect(messageFor(subject, intent, grant.created)).toBe(digest);
  for (const patch of [{ method: 'passkey' }, { owner: f.owner }, { delegate: f.owner }, { chainId: 1 },
    { audience: 'other' }, { resources: ['vault:*'] }, { resources: ['vault:impact-profile'] }, { operations: ['record.put'] }, { noSubdelegation: false },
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

it('enables profile access only for the enrolled Google subject and current session', async t => {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  const f = fixture(db);
  f.vault.profile = async q => q.command.op === 'record.get' ? { ok: true, revision: 0, record: null }
    : { ok: true, revision: q.command.revision + 1 };
  const { input, proof, interact, act } = await f.person(f.actor, 'google');
  if (proof.kind !== 'google') throw Error('Google proof required');
  const subject = { iss: proof.iss, sub: proof.sub, rotation: proof.rotation };
  const state = await act({ action: 'summary' });
  expect(state).toMatchObject({ action: 'summary', method: 'google', grants: [] });
  expect(JSON.stringify(state)).not.toContain(proof.sub);
  const { issuer: iss, audience: aud, chainId } = settings;
  const request = { iss, aud, chainId, agent: input.agent, proof };
  expect(await f.gate.open(request)).toBeNull();
  for (const invalid of [{ iss: 'https://other.example' }, { rotation: 1 }, { sub: 'bad#input' }, { hash: proof.sub }])
    expect(await f.gate.open({ ...request, proof: { ...proof, ...invalid, nonce: random() } as never })).toBeNull();
  // The fixture intentionally uses the same controller for both subjects.
  // Even that controller may not replace the pin with an email enrollment.
  await expect(f.person(f.actor)).rejects.toThrow('test private login failed');
  await f.person(f.owner);
  expect(await act({ action: 'delegate', delegate: f.owner, displayName: 'Alex', confirm: true })).toBeNull();
  expect(await interact(get)).toBeNull();
  async function review() {
    const prepared = await interact({ op: 'profile.prepare' });
    if (!prepared || !('op' in prepared) || prepared.op !== 'profile.prepare') throw Error('Review refused');
    expect(prepared.grant).toMatchObject({ method: 'google', owner: f.actor, controller: null });
    expect(JSON.stringify(prepared)).not.toContain(proof.sub);
    const intent = { kind: 'profile', agent: f.actor, grant: prepared.grant } as const;
    expect(messageFor(subject, intent, prepared.grant.created)).toBe(prepared.digest);
    expect(() => messageFor({ hash: subject.sub, rotation: 0 }, intent, prepared.grant.created)).toThrow();
    return { op: 'profile.enable', confirm: true, nonce: prepared.grant.nonce } as const;
  }
  expect(await interact({ ...await review(), signature: random() })).toBeNull();
  const enabled = await review();
  const other = await f.person(f.actor, 'google');
  expect(await other.interact(enabled)).toBeNull();
  expect(await interact(enabled)).toMatchObject({ enabled: true });
  expect(await interact(enabled)).toBeNull();
  expect(await interact(put)).toEqual({ ok: true, revision: 1 });
  expect(await interact(get)).toMatchObject({ ok: true });
  expect(await other.interact(get)).toBeNull();
  expect(await act({ action: 'logout' })).toEqual({ action: 'logout' });
  expect(await interact(get)).toBeNull();
});

it.for(['email', 'google'] as const)('opens only the exact %s session grant and reuses its verified proof', async (method, t) => {
  const f = await station(t, method);
  const { interact } = f.user;
  const approve = vi.spyOn(f.service, 'approve');
  const verify = vi.spyOn(f.service, 'verify');
  expect(await interact(status)).toEqual({ ...status, enabled: false, expires: null });
  expect(await interact(get)).toBeNull();
  expect(await interact(put)).toBeNull();
  for (const extra of [{ owner: f.actor }, { confirm: true }, { grant: {} }, { nonce: random() }, { signature: random() }])
    expect(await interact({ ...open, ...extra } as never)).toBeNull();
  expect(approve).not.toHaveBeenCalled();
  const opened = await interact(open);
  expect(opened).toEqual({ ...open, enabled: true, expires: expect.any(Number) });
  expect(await interact(open)).toEqual(opened);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(f.profile).not.toHaveBeenCalled();
  const [key, saved] = [...f.rows].find(([,row]) => 'wrapper' in row)!;
  const { grant } = personProfileAccess.parse(saved);
  expect(grant).toMatchObject({ method, owner: f.actor, noSubdelegation: true, resources: ['vault:impact-profile', 'vault:content.catalog', 'vault:content.artifact.*', 'vault:memory.facts', 'vault:person.tasks', 'vault:person.addressbook', 'vault:playbook.drafts'],
    operations: ['record.get','record.put'], kmsKeyRef: 'akcs:vault-kek:' + f.actor });
  expect(await interact(get)).toEqual({ ok: true, revision: 0, record: null });
  expect(await interact(put)).toEqual({ ok: true, revision: 1 });
  expect(f.profile.mock.calls[0]![0].authorization).toEqual(saved);
  // Corrupt or unavailable proof must never cause a silent replacement.
  f.rows.delete(key);
  expect(await interact(open)).toBeNull();
  f.rows.set(key, saved);
  verify.mockResolvedValueOnce(false);
  expect(await interact(open)).toBeNull();
  expect(approve).toHaveBeenCalledTimes(1);
  expect(await interact(off)).toEqual({ ...off, enabled: false, expires: null });
  expect(await interact(status)).toEqual(manual);
  expect(await interact(open)).toBeNull();
  expect(await interact(get)).toBeNull();
  const later = await f.person(f.actor, method);
  expect(await later.interact(open)).toMatchObject({ enabled: true });
  expect(await interact(status)).toEqual(manual);
  const { approve: deliberate } = await f.review();
  expect(await interact(deliberate)).toMatchObject({ enabled: true });
  expect(await interact(open)).toMatchObject({ enabled: true });
  expect(await interact(get)).toMatchObject({ ok: true });
});

it('does not replace a pending review, reopen an older session or race a withdrawal', async t => {
  const f = await station(t);
  const { interact } = f.user;
  const { approve } = await f.review();
  expect(await interact(status)).toEqual(manual);
  expect(await interact(open)).toBeNull();
  expect(await interact(approve)).toMatchObject({ enabled: true });
  const old = await f.person(f.actor);
  // An older active session has no positive eligibility marker.
  f.db.exec('DELETE FROM private_agent_profile_open');
  expect(await old.interact(open)).toBeNull();
  expect(await old.interact(status)).toEqual(manual);
  const fresh = await f.person(f.actor);
  const [racing, withdrawn] = await Promise.all([fresh.interact(open), fresh.interact(off)]);
  expect(racing).toBeNull();
  expect(withdrawn).toMatchObject({ enabled: false });
  expect(await fresh.interact(status)).toEqual(manual);
  expect(await fresh.interact(open)).toBeNull();
  const interrupted = await f.person(f.actor);
  const sign = vi.spyOn(f.service, 'approve');
  f.state.interrupt = () => { f.state.interrupt = undefined; void interrupted.interact(off); };
  expect(await interrupted.interact(open)).toBeNull();
  expect(await interrupted.interact(open)).toBeNull();
  expect(await interrupted.interact(status)).toEqual(manual);
  expect(sign).toHaveBeenCalledTimes(1);
  expect(f.profile).not.toHaveBeenCalled();
});

it('allows a single automatic attempt even under contention or interrupted signing', async t => {
  const f = await station(t);
  const { interact } = f.user;
  const approve = vi.spyOn(f.service, 'approve');
  const results = await Promise.all([interact(open), interact(open)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(await interact(open)).toMatchObject({ enabled: true });
  const next = await f.person(f.actor);
  approve.mockRejectedValueOnce(Error('test interrupted signature'));
  expect(await next.interact(open)).toBeNull();
  expect(await next.interact(status)).toEqual(manual);
  expect(await next.interact(open)).toBeNull();
  expect(await next.interact(get)).toBeNull();
  const logout = await f.person(f.actor);
  await logout.act({ action: 'logout' });
  expect(await logout.interact(open)).toBeNull();
  expect(f.db.prepare('SELECT session FROM private_agent_profile_open').all()).toEqual([]);
});
