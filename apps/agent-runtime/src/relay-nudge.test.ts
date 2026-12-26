import { describe, expect, it, vi } from 'vitest';
import { askRelay, MESSAGE_SENT } from './relay-nudge.js';

const sent = [{ topics: ['0x01'] }, { topics: [MESSAGE_SENT] }];
describe('askRelay', () => {
  it('asks the relay to look at this chain when a payment left for another one', async () => {
    const nudge = vi.fn(async () => ({ asked: true, delivered: 1, waiting: 0 }));
    await askRelay({ nudge }, 3432073, sent);
    expect(nudge.mock.calls).toEqual([[3432073]]);
  });
  it('asks nothing for any other operation', async () => {
    const nudge = vi.fn(async () => ({ asked: true }));
    await askRelay({ nudge }, 3432073, [{ topics: ['0x01'] }, { topics: [] }]);
    await askRelay({ nudge }, 3432073, undefined);
    expect(nudge).not.toHaveBeenCalled();
  });
  it('never fails the payment: no relay, or one that does not answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(askRelay(undefined, 1, sent)).resolves.toBeUndefined();
    await expect(askRelay({ nudge: async () => { throw Error('down'); } }, 1, sent)).resolves.toBeUndefined();
  });
  it('knows the event the live bridge emits', () => { expect(MESSAGE_SENT).toMatch(/^0x[0-9a-f]{64}$/); });
});
