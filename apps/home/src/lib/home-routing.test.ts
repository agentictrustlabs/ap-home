import { afterEach, describe, expect, it, vi } from 'vitest';
import { homeRoutingPolicy, routeChange } from './home-routing';

const estate = 'example.estate';
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });

describe('owner-chosen Home routing, spec 470 T18', () => {
  it('keeps existing deployments unchanged and fails closed on an unknown policy', () => {
    expect(homeRoutingPolicy(undefined)).toBe('legacy');
    expect(homeRoutingPolicy('legacy')).toBe('legacy');
    expect(homeRoutingPolicy('owner-choice')).toBe('owner-choice');
    expect(() => homeRoutingPolicy('owner_option')).toThrow();
    expect(routeChange('automatic', null, estate, false)).toBe('write');
    expect(routeChange('automatic', estate, estate, false)).toBe('unchanged');
  });
  it('never creates a route from an automated visit or retry, including after a previous public listing', () => {
    for (const current of [null, '', estate, 'other.estate']) {
      expect(routeChange('automatic', current, estate, true)).toBe('deny');
    }
  });
  it('requires an explicit decision and a successful read before changing this estate only', () => {
    for (const act of ['publish', 'withdraw'] as const) {
      expect(routeChange(act, null, estate, true)).toBe('deny');
      expect(routeChange(act, 'other.estate', estate, true)).toBe('deny');
      expect(routeChange(act, estate, estate, false)).toBe('deny');
    }
    expect(routeChange('publish', '', estate, true)).toBe('write');
    expect(routeChange('publish', estate, estate, true)).toBe('unchanged');
    expect(routeChange('withdraw', estate, estate, true)).toBe('write');
    expect(routeChange('withdraw', '', estate, true)).toBe('unchanged');
  });
  it('requires an explicit yes for email discovery and still recognizes a privately invited agent', async () => {
    vi.stubEnv('NEXT_PUBLIC_HOME_ROUTING', 'owner-choice');
    const { agentsOfEmailHash, ownersOfEmailHash, recordEmailOwner, emailHash, setFindableByEmail } = await import('./kv-indexer');
    const store = new Map<string, string>();
    const kv = { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); } };
    const agent = 'eip155:84532:0x1111111111111111111111111111111111111111';
    const hash = await emailHash('person@example.org');
    await recordEmailOwner(kv, 'person@example.org', agent as never);
    expect(await agentsOfEmailHash(kv, hash)).toEqual([agent.slice(-42)]);
    expect(await ownersOfEmailHash(kv, hash)).toEqual([]);
    await setFindableByEmail(kv, agent, true);
    expect(await ownersOfEmailHash(kv, hash)).toEqual([agent]);
    await setFindableByEmail(kv, agent, false);
    expect(await ownersOfEmailHash(kv, hash)).toEqual([]);
  });
  it('blocks both onboarding and the last write boundary before a signer or RPC is reached', async () => {
    vi.stubEnv('NEXT_PUBLIC_HOME_ROUTING', 'owner-choice');
    vi.stubEnv('NEXT_PUBLIC_ESTATE_NAME', estate);
    const { declareEstateIfConfigured } = await import('../home/onboarding');
    const { declareEstate } = await import('../connect-client');
    const fetch = vi.fn(() => { throw Error('unexpected request'); });
    vi.stubGlobal('fetch', fetch);
    const sign = vi.fn(async () => '0x01' as const);
    for (const address of ['0x' + 'ab'.repeat(20), '0x' + 'cd'.repeat(20)] as const) {
      await declareEstateIfConfigured(address as never, 'email', { token: 'test-only' });
      await declareEstateIfConfigured(address as never, 'google', { token: 'test-only' });
      expect(await declareEstate(address as never, estate, sign)).toEqual({ ok: false, error: 'owner_choice_required' });
    }
    expect(sign).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
