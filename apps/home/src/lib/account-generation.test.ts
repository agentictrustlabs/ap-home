import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { accountMover, moveCalls, needsMove } from './account-generation';

const A = `0x${'a1'.repeat(20)}` as Address, OLD = `0x${'01'.repeat(20)}` as Address, NEW = `0x${'02'.repeat(20)}` as Address;
const BRIDGE = `0x${'b1'.repeat(20)}` as Address, DM = `0x${'d5'.repeat(20)}` as Address;
const reader = (factory: Address, code = '0x6001') => ({ getCode: vi.fn(async () => code), readContract: vi.fn(async () => factory) });
const sign = async () => '0x' as Hex;
const mover = (r: ReturnType<typeof reader>, execute = vi.fn(async () => ({ ok: true as const }))) =>
  ({ execute, move: accountMover({ previous: { bridge: BRIDGE, factory: OLD }, delegationManager: DM, reader: () => r, execute }) });

describe('an account made under the earlier contracts', () => {
  it('moves in one operation, in the order the bridge needs', () => {
    const abi = parseAbi(['function upgradeToAndCall(address,bytes)', 'function completeMove(bytes)', 'function setDelegationManager(address)']);
    const calls = moveCalls(A, BRIDGE, DM);
    expect(calls.every((c) => c.to === A && c.value === 0n)).toBe(true);
    const d = calls.map((c) => decodeFunctionData({ abi, data: c.data }));
    expect(d.map((x) => x.functionName)).toEqual(['upgradeToAndCall', 'completeMove', 'setDelegationManager']);
    expect(String(d[0]!.args[0]).toLowerCase()).toBe(BRIDGE);
    expect(String(d[2]!.args[0]).toLowerCase()).toBe(DM);
  });
  it('is recognised by its factory; a new, undeployed or borrowed-code account is left alone', async () => {
    expect(await needsMove(reader(OLD), A, OLD)).toBe(true);
    expect(await needsMove(reader(NEW), A, OLD)).toBe(false);
    for (const code of ['0x', `0xef0100${'11'.repeat(20)}`]) {
      const r = reader(OLD, code);
      expect(await needsMove(r, A, OLD)).toBe(false);
      expect(r.readContract).not.toHaveBeenCalled();
    }
  });
  it('moves once however many ask at the same time', async () => {
    const m = mover(reader(OLD));
    expect(await Promise.all([m.move(A, sign), m.move(A.toUpperCase().replace('0X', '0x') as Address, sign)])).toEqual([{ moved: true }, { moved: true }]);
    expect(m.execute).toHaveBeenCalledTimes(1);
  });
  it('a failed move is an error, nothing is remembered, and the next try moves it', async () => {
    const execute = vi.fn().mockResolvedValueOnce({ ok: false, error: 'busy' }).mockResolvedValue({ ok: true });
    const m = mover(reader(OLD), execute as never);
    await expect(m.move(A, sign)).rejects.toThrow('nothing was signed');
    expect(await m.move(A, sign)).toEqual({ moved: true });
  });
  it('an unreadable chain throws, and an estate that never moved reads nothing', async () => {
    const r = reader(OLD); r.getCode.mockRejectedValue(new Error('down'));
    await expect(mover(r).move(A, sign)).rejects.toThrow('down');
    const none = reader(OLD);
    expect(await accountMover({ previous: null, delegationManager: DM, reader: () => none, execute: vi.fn() })(A, sign)).toEqual({ moved: false });
    expect(none.getCode).not.toHaveBeenCalled();
  });
});
