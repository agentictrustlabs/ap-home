import { describe, expect, it } from 'vitest';
import { HolderReadReuse, HOLDER_READ_REUSE_MS } from '../src/holder-read-reuse.js';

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

describe('holder read reuse', () => {
  it('reuses positive answers inside one approval and reads again after the window', async () => {
    const { state, all } = world();
    await all('consent');
    for (const action of ['redeem', 'custody', 'authorize', 'read', 'sign', 'inspect', 'deliver'] as const) {
      state.now += 500;
      expect(await all(action)).toEqual([true, true, { email: 'a@example.invalid' }]);
    }
    expect(state.calls).toEqual({ custody: 1, verify: 1, read: 1 });
    state.now += HOLDER_READ_REUSE_MS;
    await all('inspect');
    expect(state.calls).toEqual({ custody: 2, verify: 2, read: 2 });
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
