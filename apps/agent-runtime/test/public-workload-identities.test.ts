import { describe, it, expect } from 'vitest';
import { parseWimseAgentIdentifier } from '@agenticprimitives/admission';
import worker, { type Env } from '../src/index.js';

const first = '0x' + 'Aa'.repeat(20);
const second = '0x' + 'b1'.repeat(20);
const env = { CHAIN_ID: '34348', WIMSE_TRUST_DOMAIN: 'estate.example', HARNESS_AGENT_SA: first,
  INTERACTIONS_SERVICE_SA: first.toLowerCase(), WIMSE_REGISTRY_SA: second };
function get(query = '', overrides: Partial<typeof env> = {}) {
  return worker.fetch(new Request('https://worker.example/workload-identities' + query), { ...env, ...overrides } as Env);
}
describe('public workload discovery', () => {
  it('resolves one canonical identifier for each declared agent across its roles', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const { identities } = await response.json() as { identities: Array<{ agentId: string; identifier: string; roles: string[] }> };
    expect(identities.map(row => row.roles)).toEqual([['harness', 'interactions'], ['registry']]);
    for (const row of identities) {
      expect(parseWimseAgentIdentifier(row.identifier)?.agentId).toBe(row.agentId);
      const resolved = await get('?identifier=' + encodeURIComponent(row.identifier));
      expect(await resolved.json()).toEqual(row);
    }
    const unrelated = 'wimse://estate.example/agent/eip155/34348/0x' + 'ca'.repeat(20);
    expect((await get('?identifier=' + encodeURIComponent(unrelated))).status).toBe(404);
  });
  it('publishes only configured estates and rejects a partial inventory', async () => {
    expect((await get('', { WIMSE_TRUST_DOMAIN: undefined })).status).toBe(404);
    expect((await get('', { WIMSE_REGISTRY_SA: undefined })).status).toBe(503);
    expect((await get('', { WIMSE_TRUST_DOMAIN: 'https://invalid.example' })).status).toBe(503);
  });
});

describe('town-published workload identities', () => {
  const entry = { estate: 'fixture', how: 'agent-zone', smartAgent: first };
  const roster = { estate: 'fixture', read: 5, truncated: false, agents: [entry, { ...entry, smartAgent: first.toLowerCase() }] };
  const getDirectory = (snapshot: unknown, path = '') => worker.fetch(new Request('https://worker.example/workload-identities/published' + path), {
    ...env, ESTATE_ID: 'fixture', WIMSE_TOWN: { fetch: async () => Response.json(snapshot) },
  } as unknown as Env);
  it('resolves distinct published accounts, including aliases, only from the selected estate', async () => {
    const snapshot = { chain: { id: 34348 }, residents: { fixture: roster, other: { ...roster, agents: [{ ...entry, smartAgent: second }] } } };
    const r = await getDirectory(snapshot);
    const row = { agentId: 'eip155:34348:' + first.toLowerCase(), identifier: 'wimse://estate.example/agent/eip155/34348/' + first.toLowerCase() };
    expect(await r.json()).toEqual({ estate: 'fixture', trustDomain: 'estate.example', source: 'town-published-endpoints', identities: [row] });
    expect(await (await getDirectory(snapshot, '?identifier=' + encodeURIComponent(row.identifier))).json()).toEqual(row);
    expect((await getDirectory(snapshot, '?identifier=absent')).status).toBe(404);
  });
  it('withholds incomplete, mixed-estate and wrong-chain snapshots', async () => {
    for (const changed of [{ ...roster, truncated: true }, { ...roster, agents: [{ ...entry, estate: 'other' }] }, { ...roster, read: 0 }]) {
      expect((await getDirectory({ chain: { id: 34348 }, residents: { fixture: changed } })).status).toBe(503);
    }
    expect((await getDirectory({ chain: { id: 1 }, residents: { fixture: roster } })).status).toBe(503);
  });
});
