import { describe, expect, it } from 'vitest';
import { inAccountOrder } from './account-order';

describe('one account’s operations take turns', () => {
  it('starts the next only when the one before it has ended, also when that one failed; another account does not wait', async () => {
    const log: string[] = [];
    let end!: () => void;
    const first = inAccountOrder('0xAb', async () => { log.push('a1'); await new Promise<void>((r) => { end = r; }); log.push('a1 done'); throw Error('no'); });
    const second = inAccountOrder('0xab', async () => { log.push('a2'); return 2; });
    await inAccountOrder('0xcd', async () => { log.push('b'); });
    expect(log).toEqual(['a1', 'b']);
    end();
    await expect(first).rejects.toThrow('no');
    expect(await second).toBe(2);
    expect(log).toEqual(['a1', 'b', 'a1 done', 'a2']);
  });
});
