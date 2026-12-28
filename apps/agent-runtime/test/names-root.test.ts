// Spec 459 I1 — on a rooted town, NAME reads go to the root's chain; type reads and writes stay on this chain.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AgentNamingClient as PackageNamingClient } from '@agenticprimitives/agent-naming';
import { namesRootFrom, rootedNamingClient, type NamesRoot } from '../src/names-root-core.js';

const TOWN = { rpcUrl: 'https://town.example/rpc', chainId: 3437649, registry: `0x${'11'.repeat(20)}` as const, universalResolver: `0x${'22'.repeat(20)}` as const, profileResolver: `0x${'33'.repeat(20)}` as const };
const ROOT: NamesRoot = { rpcUrl: 'https://commons.example/rpc', chainId: 3431798, registry: `0x${'aa'.repeat(20)}`, universalResolver: `0x${'bb'.repeat(20)}` };
const AGENT = `0x${'cd'.repeat(20)}` as const;

afterEach(() => vi.restoreAllMocks());

/** Which chain each package read ran on: `this.opts.chainId` at the call. */
function spyChains() {
  const seen: Record<string, number[]> = {};
  for (const m of ['resolveName', 'reverseResolve', 'getRecords', 'recordExists', 'readDerivedType'] as const) {
    const original = PackageNamingClient.prototype[m];
    vi.spyOn(PackageNamingClient.prototype, m).mockImplementation(function (this: PackageNamingClient, ...args: unknown[]) {
      // Let the package route rooted reads before observing the destination.
      if (this.rooted && m !== 'readDerivedType') return Reflect.apply(original, this, args) as never;
      (seen[m] ??= []).push(this.opts.chainId);
      return Promise.resolve(m === 'resolveName' ? AGENT : m === 'readDerivedType' ? { agentType: 'person', serviceRole: null, agentKind: null, agentSubtype: null } : m === 'getRecords' ? {} : m === 'recordExists' ? true : 'maya.me') as never;
    });
  }
  return seen;
}

describe('names at the root', () => {
  it('reads names on the root chain and types on the town chain', async () => {
    const seen = spyChains();
    const C = rootedNamingClient(() => ROOT);
    const c = new C(TOWN);
    await c.resolveName('maya.me'); await c.reverseResolve(AGENT); await c.getRecords('maya.me'); await c.recordExists(`0x${'00'.repeat(32)}`);
    await c.readDerivedType(AGENT);
    expect(seen.resolveName).toEqual([ROOT.chainId]);
    expect(seen.reverseResolve).toEqual([ROOT.chainId]);
    expect(seen.getRecords).toEqual([ROOT.chainId]);
    expect(seen.recordExists).toEqual([ROOT.chainId]);
    expect(seen.readDerivedType).toEqual([TOWN.chainId]);
  });

  it('is the package client when no root is named, or the root is this chain', async () => {
    const seen = spyChains();
    await new (rootedNamingClient(() => null))(TOWN).resolveName('maya.me');
    await new (rootedNamingClient(() => ({ ...ROOT, chainId: TOWN.chainId })))(TOWN).resolveName('maya.me');
    expect(seen.resolveName).toEqual([TOWN.chainId, TOWN.chainId]);
  });

  it('takes all four settings or none, and refuses half a root', () => {
    expect(namesRootFrom({})).toBeNull();
    expect(namesRootFrom({ rpcUrl: ROOT.rpcUrl, chainId: String(ROOT.chainId), registry: ROOT.registry, universalResolver: ROOT.universalResolver })).toEqual(ROOT);
    expect(() => namesRootFrom({ rpcUrl: ROOT.rpcUrl, chainId: String(ROOT.chainId) })).toThrow(/incomplete/);
    expect(() => namesRootFrom({ rpcUrl: 'not a url', chainId: '1', registry: ROOT.registry, universalResolver: ROOT.universalResolver })).toThrow(/incomplete/);
  });
});
