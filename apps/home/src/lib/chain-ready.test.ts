import { expect, it, vi } from 'vitest';
import { chainReady } from './chain-ready';

it('says it once a minute, with nothing in it, and a failure reaches nobody', async () => {
  const ask = vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch;
  chainReady(1_000_000, ask); chainReady(1_030_000, ask); chainReady(1_060_001, ask);
  await Promise.resolve();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenCalledWith('/a2a/custody/ready', { method: 'POST', cache: 'no-store' });
});
