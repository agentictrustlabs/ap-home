import { describe, expect, it } from 'vitest';
import { HolderReadReuse, HOLDER_READ_AHEAD_MS, HOLDER_READ_REUSE_MS } from '../src/holder-read-reuse.js';

const wire = { salt: '1' } as never;
const actor = { kind: 'eoa', address: '0x' + '7'.repeat(40) } as never;

function world() {
  const state = { now: 1_000_000, custody: true, verify: true, mailbox: { email: 'a@example.invalid' } as object | null,
    calls: { custody: 0, verify: 0, read: 0 }, fail: false };
  const reuse = new HolderReadReuse(() => state.now);
  const ports = (action: Parameters<HolderReadReuse['ports']>[0]) => reuse.ports(action, () => 'grant-1', {
    async custody() { state.calls.custody++; if (state.fail) throw Error('rpc'); return state.custody; },
    async verify() { state.calls.verify++; return state.verify; },
    async read() { state.calls.read++; return state.mailbox as never; },
  });
  const all = async (action: Parameters<HolderReadReuse['ports']>[0]) => {
    const p = ports(action);
    return [await p.custody(actor), await p.verify(wire), await p.read(wire)] as const;
  };
  return { state, all, ports };
}

describe('the name proof reads custody under the same rule (spec 466 L32)', () => {
  it('a consent is read live, its accesses share the answer, and a removed custodian is refused', async () => {
    let at = 1_000_000, reads = 0, holds = true;
    const reuse = new HolderReadReuse(() => at);
    const ask = (action: Parameters<HolderReadReuse['custody']>[0], who = actor) => reuse.custody(action, who, async () => { reads++; return holds; });
    for (const action of ['consent', 'redeem', 'custody', 'authorize', 'enrolment', 'sign', 'inspect'] as const) expect(await ask(action)).toBe(true);
    expect(reads).toBe(1);
    // Another credential of the same person never uses this answer.
    await ask('redeem', { kind: 'passkey', digest: '0x1' } as never);
    expect(reads).toBe(2);
    holds = false;
    expect(await ask('consent')).toBe(false); // a new consent is read live, and its refusal ends the kept answer
    expect(await ask('inspect')).toBe(false);
    holds = true; await ask('consent'); holds = false;
    at += HOLDER_READ_REUSE_MS;
    expect(await ask('inspect')).toBe(false);
  });
});

describe('holder read reuse', () => {
  it('reuses positive answers inside one approval and reads again after the window', async () => {
    const { state, all } = world();
    await all('consent');
    for (const action of ['redeem', 'custody', 'authorize', 'read', 'sign', 'inspect', 'deliver'] as const) {
      state.now += 400;
      expect(await all(action)).toEqual([true, true, { email: 'a@example.invalid' }]);
    }
    expect(state.calls).toEqual({ custody: 1, verify: 1, read: 1 });
    state.now += HOLDER_READ_REUSE_MS;
    await all('inspect');
    expect(state.calls).toEqual({ custody: 2, verify: 2, read: 2 });
  });

  it('starts one new read for an answer older than three seconds and never waits for it', async () => {
    const { state, all, ports } = world();
    await all('consent');
    state.now += HOLDER_READ_AHEAD_MS;
    // The kept answers are returned. One new read of each has started.
    state.mailbox = { email: 'b@example.invalid' };
    expect(await all('inspect')).toEqual([true, true, { email: 'a@example.invalid' }]);
    expect(await all('inspect')).toEqual([true, true, { email: 'b@example.invalid' }]);
    expect(state.calls).toEqual({ custody: 2, verify: 2, read: 2 });
    // The new answers count their age from the start of their own read.
    state.now += HOLDER_READ_REUSE_MS - 1;
    await all('inspect');
    await all('inspect');
    expect(state.calls).toEqual({ custody: 3, verify: 3, read: 3 });
    // A refusal from the new read forgets the kept answer. The next action reads live.
    state.now += HOLDER_READ_AHEAD_MS;
    state.custody = false;
    expect(await ports('inspect').custody(actor)).toBe(true);
    await Promise.resolve();
    expect(await ports('inspect').custody(actor)).toBe(false);
    // A failed new read leaves the kept answer until the window ends, then the read is live.
    state.custody = true;
    expect(await ports('inspect').custody(actor)).toBe(true);
    state.now += HOLDER_READ_AHEAD_MS;
    state.fail = true;
    expect(await ports('inspect').custody(actor)).toBe(true);
    await Promise.resolve();
    expect(await ports('inspect').custody(actor)).toBe(true);
    state.now += HOLDER_READ_REUSE_MS;
    await expect(ports('inspect').custody(actor)).rejects.toThrow('rpc');
  });

  it('drops a new read that a write or a new consent overtook', async () => {
    const { state, all, ports } = world();
    await all('consent');
    state.now += HOLDER_READ_AHEAD_MS;
    let release!: (v: object) => void;
    const slow = new Promise<object>(r => { release = r; });
    const reuse = new HolderReadReuse(() => state.now);
    const reads = { n: 0 };
    const p = (action: Parameters<HolderReadReuse['ports']>[0]) => reuse.ports(action, () => 'grant-1', {
      async custody() { return true; }, async verify() { return true; },
      async read() { reads.n++; return (reads.n === 2 ? await slow : { email: 'n' + reads.n }) as never; },
    });
    expect(await p('consent').read(wire)).toEqual({ email: 'n1' });
    state.now += HOLDER_READ_AHEAD_MS;
    expect(await p('inspect').read(wire)).toEqual({ email: 'n1' });
    // A write forgets everything while the second read is still out.
    p('write');
    expect(await p('inspect').read(wire)).toEqual({ email: 'n3' });
    release({ email: 'before-the-write' });
    await slow; await Promise.resolve();
    expect(await p('inspect').read(wire)).toEqual({ email: 'n3' });
    void all; void ports;
  });

  it('reads live for every new consent, session and readiness check', async () => {
    const { state, all } = world();
    for (const action of ['consent', 'session', 'ready', 'consent'] as const) await all(action);
    expect(state.calls).toEqual({ custody: 4, verify: 4, read: 4 });
    // A revocation seen by a new consent is what later actions see.
    state.custody = false;
    expect((await all('consent'))[0]).toBe(false);
    state.custody = true;
    state.now += 1;
    expect((await all('inspect'))[0]).toBe(true);
    expect(state.calls.custody).toBe(6);
  });

  it('never keeps a refusal, a missing mailbox or a failed read', async () => {
    const { state, all, ports } = world();
    Object.assign(state, { custody: false, verify: false, mailbox: null });
    expect(await all('inspect')).toEqual([false, false, null]);
    Object.assign(state, { custody: true, verify: true, mailbox: { email: 'b@example.invalid' } });
    expect(await all('inspect')).toEqual([true, true, { email: 'b@example.invalid' }]);
    expect(state.calls).toEqual({ custody: 2, verify: 2, read: 2 });
    state.now += HOLDER_READ_REUSE_MS;
    state.fail = true;
    await expect(ports('inspect').custody(actor)).rejects.toThrow('rpc');
    state.fail = false;
    expect(await ports('inspect').custody(actor)).toBe(true);
  });

  it('reads live for a grant or a write and forgets what it held', async () => {
    const { state, all } = world();
    await all('consent');
    await all('write');
    expect(state.calls).toEqual({ custody: 2, verify: 2, read: 2 });
    await all('inspect');
    expect(state.calls).toEqual({ custody: 3, verify: 3, read: 3 });
    await all('grant');
    await all('inspect');
    expect(state.calls).toEqual({ custody: 5, verify: 5, read: 5 });
  });

  it('returns a private copy of the mailbox and shares one read between overlapping callers', async () => {
    const { state, ports } = world();
    const [a, b] = await Promise.all([ports('inspect').read(wire), ports('inspect').read(wire)]);
    expect(state.calls.read).toBe(1);
    (a as { email: string }).email = 'changed';
    expect(b).toEqual({ email: 'a@example.invalid' });
    expect(await ports('inspect').read(wire)).toEqual({ email: 'a@example.invalid' });
  });
});
