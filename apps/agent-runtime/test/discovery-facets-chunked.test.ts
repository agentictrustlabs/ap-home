// ap-town's discovery reader answers at most 500 subjects a `/lookup` call and refuses more (400, since 2026-12-02).
// NEGATIVE TWIN: `fetchDiscoveryFacets` sent every member in one call, so an organization of 501+ members got no facets at
// all (the read came back null, "degraded"). It now asks in chunks of 500 and merges.
import { describe, it, expect } from 'vitest';
import { fetchDiscoveryFacets, DISCOVERY_LOOKUP_MAX } from '../src/discovery-facets.js';

const addr = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
function reader() {
  const calls: number[] = [];
  const DISCOVERY_MCP = { fetch: async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/trust') return new Response(JSON.stringify({ ok: true, endorsements: [] }));
    const agents = (JSON.parse(String(init.body)) as { agents: string[] }).agents;
    calls.push(agents.length);
    if (agents.length > DISCOVERY_LOOKUP_MAX) return new Response(JSON.stringify({ ok: false, error: 'at most 500 per call' }), { status: 400 });
    return new Response(JSON.stringify({ ok: true, results: agents.map((a) => ({ smartAgent: a, name: `${a.slice(-4)}.me` })) }));
  } };
  return { env: { DISCOVERY_MCP } as never, calls };
}

describe('discovery facets are read in chunks of 500', () => {
  it('1,201 members: three lookups (500, 500, 201), every member enriched', async () => {
    const r = reader();
    const members = Array.from({ length: 1201 }, (_, i) => addr(i + 1));
    const out = await fetchDiscoveryFacets(r.env, members);
    expect(r.calls).toEqual([500, 500, 201]);
    expect(Object.keys(out ?? {})).toHaveLength(1201);
  });
  it('a chunk that fails makes the whole read degraded (null), never a partial map', async () => {
    const r = reader();
    const env = { DISCOVERY_MCP: { fetch: async (url: string, init: RequestInit) => ((JSON.parse(String(init.body)) as { agents: string[] }).agents[0] === addr(501) ? new Response('', { status: 503 }) : r.env.DISCOVERY_MCP.fetch(url, init)) } } as never;
    expect(await fetchDiscoveryFacets(env, Array.from({ length: 600 }, (_, i) => addr(i + 1)))).toBeNull();
  });
});
