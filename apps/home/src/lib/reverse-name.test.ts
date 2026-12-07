import { afterEach, expect, it, vi } from 'vitest';
import { reverseAgentName } from './reverse-name';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('reads a newly published name after a miss or an unavailable resolver', async () => {
  const address = '0x00000000000000000000000000000000000000aa';
  const lookup = vi.fn()
    .mockResolvedValueOnce(Response.json({ name: null }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ name: 'new-reader.me' }));
  vi.stubGlobal('fetch', lookup);

  expect(await reverseAgentName(address)).toBeNull();
  expect(await reverseAgentName(address)).toBeNull();
  expect(await reverseAgentName(address)).toBe('new-reader.me');
});

it('shares lookups by address and refreshes a previously published name', async () => {
  vi.useFakeTimers();
  const address = '0x00000000000000000000000000000000000000bb';
  const lookup = vi.fn()
    .mockResolvedValueOnce(Response.json({ name: 'reader.me' }))
    .mockResolvedValueOnce(Response.json({ name: null }));
  vi.stubGlobal('fetch', lookup);

  expect(await Promise.all([reverseAgentName(address), reverseAgentName('0x00000000000000000000000000000000000000BB')]))
    .toEqual(['reader.me', 'reader.me']);
  expect(await reverseAgentName(address)).toBe('reader.me');
  expect(lookup).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60_001);
  expect(await reverseAgentName(address)).toBeNull();
});
