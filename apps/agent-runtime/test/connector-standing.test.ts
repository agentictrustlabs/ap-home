import { describe, expect, it, vi } from 'vitest';
import { assertReadableBy, connectorHolder } from '../src/connectors/holder.js';

const asker = '0x' + 'a'.repeat(40);
const owner = '0x' + 'b'.repeat(40);
const zero = '0x' + '0'.repeat(40);
const options = { what: 'workspace', act: false, fallback: asker, mandate: null };

describe('connector owner validation (CR-4)', () => {
  it.each(['not-an-address', zero, '', '0x1234'])('refuses an invalid resolver result before consulting stewardship (%s)', async (value) => {
    const stewardOf = vi.fn(async () => true);
    await expect(connectorHolder({ ...options, args: { holder: 'team.example' },
      resolveName: async () => value, standing: { asker, stewardOf } })).rejects.toThrow();
    expect(stewardOf).not.toHaveBeenCalled();
  });

  it('requires a positive stewardship decision and valid actors', async () => {
    const stewardOf = vi.fn(async () => true);
    await expect(assertReadableBy(zero,{asker,stewardOf},'files')).rejects.toThrow();
    await expect(assertReadableBy(owner,{asker:zero,stewardOf},'files')).rejects.toThrow();
    expect(stewardOf).not.toHaveBeenCalled();
    await expect(assertReadableBy(owner,{asker,stewardOf:async () => 'false' as unknown as boolean},'files')).rejects.toThrow();
    await expect(assertReadableBy(owner,{asker,stewardOf:async () => { throw new Error('unavailable'); }},'files')).rejects.toThrow();
    await expect(assertReadableBy(owner,{asker,stewardOf},'files')).resolves.toBeUndefined();
  });

  it('keeps the verified mandate authoritative on acts and rejects non-address delegators', async () => {
    for (const delegator of [zero, 'broken']) {
      await expect(connectorHolder({ ...options, act:true, args:{}, mandate:{wire:{delegator}},
        resolveName:async () => delegator, standing:{asker} })).rejects.toThrow();
    }
    const result = await connectorHolder({...options, args:{holder:'team.example'}, act:true,
      resolveName:async () => owner, mandate:{wire:{delegator:owner}}, standing:{asker}});
    expect(result.address).toBe(owner);
  });
});
