import { expect, it, vi } from 'vitest';
import { ASK_DISCOVERY_TOOLS, ASK_DISCOVERY_TOOL_IDS, askDiscoveryInvoker } from '../../src/ask-kind-listing.js';

const id = 'list_agents_by_kind';
it('advertises one public listing and sends only the fixed filters to Town', async () => {
  expect(ASK_DISCOVERY_TOOL_IDS.has(id)).toBe(true);
  expect(ASK_DISCOVERY_TOOLS.filter(t => t.id === id)).toHaveLength(1);
  const read = vi.fn(async () => Response.json({ ok: true, truncated: true, results: [{ name: 'a.org' }] }));
  const invoke = askDiscoveryInvoker({ fetchDiscovery: read });
  const result = await invoke(id, { kind: 'org', suffix: '.org', limit: 1, unrelated: 'private' }, {} as never);
  expect(read).toHaveBeenCalledWith('/kinds?kind=org&tld=org&limit=1');
  expect(result).toMatchObject({ count: 1, complete: false, citations: ['a.org'] });
});

it('distinguishes a verified zero from an unavailable or malformed response', async () => {
  for (const response of [null, Response.json({ ok: false }), Response.json({ ok: true, results: [] })]) {
    const invoke = askDiscoveryInvoker({ fetchDiscovery: async () => response });
    await expect(invoke(id, { kind: 'org' }, {} as never)).rejects.toThrow();
  }
  const read = vi.fn(async () => Response.json({ ok: true, results: [], truncated: false }));
  const invoke = askDiscoveryInvoker({ fetchDiscovery: read });
  for (const args of [{}, { kind: 'unknown' }, { suffix: 'not a suffix' }, { kind: 'person', limit: 101 }])
    await expect(invoke(id, args, {} as never)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  await expect(invoke(id, { kind: 'org' }, {} as never)).resolves.toMatchObject({ count: 0, complete: true, reason: expect.any(String) });
  await expect(invoke('find_agents', { terms: 'example' }, {} as never)).resolves.toMatchObject({ note: expect.stringContaining(id) });
});
