// (audit P9-3) custody lookups go to the discovery reader in chunks of at most 500 addresses.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../connect-client', () => ({ resolveCredential: async () => null }));

import { lookupCustody } from './registry';

const addrs = (n: number) => Array.from({ length: n }, (_, i) => `0x${i.toString(16).padStart(40, '0')}`);

describe('lookupCustody (audit P9-3)', () => {
  it('splits 1,201 addresses into 3 requests of at most 500 and merges the answers', async () => {
    const sizes: number[] = [];
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const { subjectAgents } = JSON.parse(String(init?.body)) as { subjectAgents: string[] };
      sizes.push(subjectAgents.length);
      return new Response(JSON.stringify({ ok: true, results: Object.fromEntries(subjectAgents.map((a) => [a, true])) }), { status: 200 });
    });
    const out = await lookupCustody('https://x.test', addrs(1201), 'cred', f as unknown as typeof fetch);
    expect(sizes).toEqual([500, 500, 201]);
    expect(Object.keys(out)).toHaveLength(1201);
  });
  it('a failing chunk fails the whole lookup', async () => {
    let n = 0;
    const f = vi.fn(async () => (++n === 2 ? new Response('{}', { status: 503 }) : new Response(JSON.stringify({ ok: true, results: {} }), { status: 200 })));
    await expect(lookupCustody('https://x.test', addrs(1201), 'c', f as unknown as typeof fetch)).rejects.toThrow(/custody lookup failed/);
  });
});
