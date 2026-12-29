// The playbook and the budget are answered from the principal's own object after it has idled; a write replaces the copy
// at once, a read that began earlier never puts the old value back, and a refusal ends it.
import { describe, expect, it, vi } from 'vitest';
import { HeldRecords, HELD_MAX_MS, HELD_REFRESH_MS } from '../src/held-records.js';

const PLAYBOOK = 'archetype.assignment', BUDGET = 'agent.budget';
function world() {
  const m = new Map<string, unknown>(); let at = 1_000;
  const store = { async get(k: string) { return m.get(k); }, async put(k: string, v: unknown) { m.set(k, structuredClone(v)); }, async delete(k: string) { m.delete(k); } };
  const behind: Promise<unknown>[] = [];
  const fresh = () => new HeldRecords(store, () => at); // what an object has after it was idle: its storage, no memory
  return { m, fresh, behind, defer: (p: Promise<unknown>) => { behind.push(p); }, pass: (ms: number) => { at += ms; } };
}

describe('the records every ask reads first', () => {
  it('answers after idling without asking the vault, an absent record included', async () => {
    const w = world(); const ask = vi.fn(async () => ({ v: 1 })); const none = vi.fn(async () => null);
    await w.fresh().read(PLAYBOOK, 'g', ask, w.defer); await w.fresh().read(BUDGET, 'g', none, w.defer);
    expect(await w.fresh().read(PLAYBOOK, 'g', ask, w.defer)).toEqual({ v: 1 });
    expect(await w.fresh().read(BUDGET, 'g', none, w.defer)).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1); expect(none).toHaveBeenCalledTimes(1);
  });
  it('a written limit applies to the next ask', async () => {
    const w = world(); const h = w.fresh(); const ask = vi.fn(async () => ({ asksPerDay: 9 }));
    await h.read(BUDGET, 'g', ask, w.defer);
    await h.write(BUDGET, 'g', { asksPerDay: 1 }, async () => undefined);
    expect(await w.fresh().read(BUDGET, 'g', ask, w.defer)).toEqual({ asksPerDay: 1 });
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it('a failed write leaves no copy: the vault is asked', async () => {
    const w = world(); const h = w.fresh(); const ask = vi.fn(async () => ({ v: 1 }));
    await h.read(PLAYBOOK, 'g', ask, w.defer);
    await expect(h.write(PLAYBOOK, 'g', { v: 2 }, async () => { throw new Error('refused'); })).rejects.toThrow('refused');
    await h.read(PLAYBOOK, 'g', ask, w.defer);
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it('a read that began before or during a write never puts the older value back', async () => {
    const w = world(); const h = w.fresh();
    let before!: (v: unknown) => void, during!: (v: unknown) => void, written!: () => void;
    const a = h.read(BUDGET, 'g', () => new Promise((r) => { before = r; }), w.defer);
    await vi.waitFor(() => expect(before).toBeTypeOf('function'));
    const saving = h.write(BUDGET, 'g', { asksPerDay: 1 }, () => new Promise<void>((r) => { written = r; }));
    await vi.waitFor(() => expect(written).toBeTypeOf('function'));
    const b = h.read(BUDGET, 'g', () => new Promise((r) => { during = r; }), w.defer);
    await vi.waitFor(() => expect(during).toBeTypeOf('function'));
    written(); await saving; before({ asksPerDay: 9 }); during({ asksPerDay: 9 }); await a; await b;
    expect(await w.fresh().read(BUDGET, 'g', async () => 'asked', w.defer)).toEqual({ asksPerDay: 1 });
  });
  it('a copy older than a minute is answered while the vault is asked behind it, once', async () => {
    const w = world(); await w.fresh().read(PLAYBOOK, 'g', async () => 1, w.defer);
    w.pass(HELD_REFRESH_MS); const h = w.fresh(); const ask = vi.fn(async () => 2);
    expect(await Promise.all([h.read(PLAYBOOK, 'g', ask, w.defer), h.read(PLAYBOOK, 'g', ask, w.defer)])).toEqual([1, 1]);
    await Promise.all(w.behind);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await w.fresh().read(PLAYBOOK, 'g', ask, w.defer)).toBe(2);
  });
  it('a refusal behind the answer ends the copy; a busy vault does not', async () => {
    const w = world(); await w.fresh().read(PLAYBOOK, 'g', async () => 1, w.defer); w.pass(HELD_REFRESH_MS);
    await w.fresh().read(PLAYBOOK, 'g', async () => { throw new Error('vault read throttled (rate-limited)'); }, w.defer); await Promise.all(w.behind);
    expect(w.m.size).toBe(1);
    await w.fresh().read(PLAYBOOK, 'g', async () => { throw new Error('grant revoked'); }, w.defer); await Promise.all(w.behind);
    expect(w.m.size).toBe(0);
  });
  it('is not used under another grant, nor after a day', async () => {
    const w = world(); const ask = vi.fn(async () => 1);
    await w.fresh().read(PLAYBOOK, 'g', ask, w.defer);
    await w.fresh().read(PLAYBOOK, 'other', ask, w.defer);
    expect(ask).toHaveBeenCalledTimes(2);
    w.pass(HELD_MAX_MS); await w.fresh().read(PLAYBOOK, 'other', ask, w.defer);
    expect(ask).toHaveBeenCalledTimes(3); expect(w.behind).toHaveLength(0);
  });
  it('keeps no other record', async () => {
    const w = world(); await w.fresh().read('conversation.recent', 'g', async () => 1, w.defer);
    await w.fresh().write('conversation.recent', 'g', 2, async () => undefined);
    expect(w.m.size).toBe(0);
  });
});
