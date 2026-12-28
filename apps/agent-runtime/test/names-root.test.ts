// Spec 459 I1 — on a rooted town, NAME reads go to the root's chain; type reads and writes stay on this chain.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AgentNamingClient as PackageNamingClient } from '@agenticprimitives/agent-naming';
import { namesRootFrom, rootedNamingClient, type NamesRoot } from '../src/names-root-core.js';

const TOWN = { rpcUrl: 'https://town.example/rpc', chainId: 3437649, registry: `0x${'11'.repeat(20)}` as const, universalResolver: `0x${'22'.repeat(20)}` as const, profileResolver: `0x${'33'.repeat(20)}` as const };
const ROOT: NamesRoot = { rpcUrl: 'https://commons.example/rpc', chainId: 3431798, registry: `0x${'aa'.repeat(20)}`, universalResolver: `0x${'bb'.repeat(20)}` };
const AGENT = `0x${'cd'.repeat(20)}` as const;

afterEach(() => vi.unstubAllGlobals());

/** Which chain each read was asked of: the RPC it went to. The answers are refused, which is enough to see where they went. */
async function askedAt(read: () => Promise<unknown>): Promise<string[]> {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => { urls.push(input instanceof Request ? input.url : String(input)); return new Response('{}', { status: 400 }); });
  await read().catch(() => null);
  return [...new Set(urls)];
}

describe('names at the root', () => {
  const nameReads = (c: PackageNamingClient) => [() => c.resolveName('maya.me'), () => c.reverseResolve(AGENT), () => c.getRecords('maya.me'), () => c.recordExists(`0x${'00'.repeat(32)}`)];

  it('reads names on the root chain and types on the town chain', async () => {
    const c = new (rootedNamingClient(() => ROOT))(TOWN);
    for (const read of nameReads(c)) expect(await askedAt(read)).toEqual([ROOT.rpcUrl]);
    expect(await askedAt(() => c.readDerivedType(AGENT))).toEqual([TOWN.rpcUrl]);
  });

  it('is the package client when no root is named, or the root is this chain', async () => {
    for (const root of [null, { ...ROOT, chainId: TOWN.chainId }]) {
      for (const read of nameReads(new (rootedNamingClient(() => root))(TOWN))) expect(await askedAt(read)).toEqual([TOWN.rpcUrl]);
    }
  });

  it('takes all four settings or none, and refuses half a root', () => {
    expect(namesRootFrom({})).toBeNull();
    expect(namesRootFrom({ rpcUrl: ROOT.rpcUrl, chainId: String(ROOT.chainId), registry: ROOT.registry, universalResolver: ROOT.universalResolver })).toEqual(ROOT);
    expect(() => namesRootFrom({ rpcUrl: ROOT.rpcUrl, chainId: String(ROOT.chainId) })).toThrow(/incomplete/);
    expect(() => namesRootFrom({ rpcUrl: 'not a url', chainId: '1', registry: ROOT.registry, universalResolver: ROOT.universalResolver })).toThrow(/incomplete/);
  });
});
