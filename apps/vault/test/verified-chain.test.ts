import { describe, expect, it } from 'vitest';
import type { Hex32 } from '@agenticprimitives/verifiable-credentials';
import { createStatusFinalityReader, statusProfileAbi } from '../src/issuer-publication-journal.js';
import { finalitySource, jsonRpc, pinnedChainPort, verifiedBlockReader } from '../src/verified-chain.js';
import { chainSim, rpcResponse, SIM_ABI } from './support/chain-sim.js';

const T = 1_800_000_000;
const profile = { chainId: 41, issuer: ('0x' + '1'.repeat(40)) as `0x${string}`, resolver: ('0x' + '2'.repeat(40)) as `0x${string}`, predicate: ('0x' + '1'.repeat(64)) as Hex32 };
const setup = () => {
  const sim = chainSim(41, 'ep_town', T);
  const port = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality: sim.finality, rpc: sim.rpc });
  // The journal's reader has a port of its own: it registers the read it makes at every head (spec 466 L49).
  const own = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality: sim.finality, rpc: sim.rpc });
  return { sim, port, readFinal: createStatusFinalityReader(profile, own, () => (T + 5) * 1000) };
};
const pins = (sim: ReturnType<typeof chainSim>) => sim.s.calls.filter((c) => c.method === 'eth_call' || c.method === 'eth_getCode').map((c) => c.params[1]);

describe('the chain port over a finality service', () => {
  it('answers `finalized` and `latest` from the verified head, and never asks the node for a block tag', async () => {
    const { sim, port } = setup();
    const head = await port.getBlock({ blockTag: 'finalized' });
    expect(head).toEqual({ number: 10n, hash: sim.hashOf(10), stateRoot: sim.hashOf(10, 1), timestamp: BigInt(T) });
    expect(await port.getBlock({ blockTag: 'latest' })).toEqual(head);
    expect(sim.s.calls.every((c) => c.method === 'eth_getBlockByNumber' && /^0x[0-9a-f]+$/.test(c.params[0] as string))).toBe(true);
    expect(JSON.stringify(sim.s.calls)).not.toMatch(/finalized|latest|safe/);
  });

  it('a null head is a failed read: nothing falls back to the node’s own latest block', async () => {
    const { sim, port, readFinal } = setup();
    sim.s.down = true;
    await expect(port.getBlock({ blockTag: 'finalized' })).rejects.toThrow('no_verified_head');
    await expect(port.getBlock({ blockTag: 'latest' })).rejects.toThrow('no_verified_head');
    await expect(port.readAtHead({ address: profile.resolver, abi: SIM_ABI, functionName: 'getBytes32Property', args: [profile.issuer, profile.predicate] })).rejects.toThrow('no_verified_head');
    // The journal's reader over this port: the publication is not final, so every act stays pending.
    await expect(readFinal()).rejects.toThrow('no_verified_head');
    expect(sim.s.calls.filter((c) => c.method !== 'eth_chainId')).toEqual([]);
  });

  it('refuses a head from another chain deployment and a node that holds another block at that height', async () => {
    const { sim, port } = setup();
    sim.s.epoch = 'ep_other';
    await expect(port.getBlock({ blockTag: 'finalized' })).rejects.toThrow('no_verified_head');
    sim.s.epoch = 'ep_town'; sim.s.fork = true;
    await expect(port.getBlock({ blockTag: 'finalized' })).rejects.toThrow('reader_disagrees');
  });

  it('pins every contract and code read to the verified block’s hash (EIP-1898, canonical required)', async () => {
    const { sim, port, readFinal } = setup();
    const snapshot = await readFinal();
    expect(snapshot).toMatchObject({ block: 10n, blockHash: sim.hashOf(10), commitment: '0x' + '0'.repeat(64) });
    const head = await port.getBlock({ blockTag: 'latest' });
    expect(await port.getCode({ address: profile.resolver, blockNumber: head.number })).toBe('0x6080604052');
    expect(pins(sim)).toHaveLength(2);                                  // the commitment once, and the code
    for (const pin of pins(sim)) expect(pin).toEqual({ blockHash: sim.hashOf(10), requireCanonical: true });
  });

  it('refuses a read at a block it did not hand out as a verified head', async () => {
    const { sim, port } = setup();
    const read = (blockNumber: bigint) => port.readContract({ address: profile.resolver, abi: statusProfileAbi, functionName: 'getBytes32Property', args: [profile.issuer, profile.predicate], blockNumber });
    await expect(read(10n)).rejects.toThrow('unpinned_read');          // no head taken yet
    await port.getBlock({ blockTag: 'finalized' });
    await expect(read(9n)).rejects.toThrow('unpinned_read');           // an older number the node would answer
    await expect(port.getCode({ address: profile.resolver, blockNumber: 11n })).rejects.toThrow('unpinned_read');
    expect(await read(10n)).toBe('0x' + '0'.repeat(64));
    expect(pins(sim)).toHaveLength(1);
  });

  it('compares entry and exit: a head that moved, or a block no longer canonical, during the read is not final', async () => {
    const { sim, port, readFinal } = setup();
    // The journal's reader takes the head, reads, then asks for the block at that height and for `latest` again.
    const rpc = sim.rpc;
    let moved = false;
    const moving = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality: sim.finality, rpc: async (method, params) => {
      const out = await rpc(method, params);
      if (method === 'eth_call' && !moved) { moved = true; sim.advance(T + 2); }
      return out;
    } });
    // A block that arrives during the reading and leaves the commitment alone costs one more read of it, at the new
    // head, and never a second reading (spec 466 L46): the snapshot is still the one of the head it was taken at.
    let reads = 0;
    const at = sim.s.height;
    expect((await createStatusFinalityReader(profile, moving, () => (T + 5) * 1000, 1)()).block).toBe(BigInt(at));
    // A chain that seals a block during every read is read once.
    const restless = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality: sim.finality, rpc: async (method, params) => {
      const out = await rpc(method, params);
      if (method === 'eth_call') sim.advance(T + 10 + ++reads);
      return out;
    } });
    await expect(createStatusFinalityReader(profile, restless, () => (T + 60) * 1000, 1)()).resolves.toMatchObject({ block: BigInt(at) + 1n });
    expect(reads).toBe(2);                                              // at the head it started on, and at the newer one
    // A commitment replaced during the reading is not final, whichever block it landed in.
    let changed = 0;
    const replaced = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality: sim.finality, rpc: async (method, params) => {
      const out = await rpc(method, params);
      if (method !== 'eth_call') return out;
      sim.advance(T + 20 + ++changed);
      return changed % 2 === 0 ? '0x' + 'b'.repeat(64) : out;
    } });
    await expect(createStatusFinalityReader(profile, replaced, () => (T + 60) * 1000)()).rejects.toThrow('publication_not_final');
    expect(changed).toBe(6);                                            // three whole readings, then a refusal
    // Settled again, a reader answers at the head the chain stopped on.
    expect((await createStatusFinalityReader(profile, port, () => (T + 60) * 1000)()).block).toBe(BigInt(sim.s.height));
    // `readAtHead` does the same for a single read: the block must still be canonical at its height afterwards.
    const forking = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality: sim.finality, rpc: async (method, params) => {
      const out = await rpc(method, params);
      if (method === 'eth_call') sim.s.fork = true;
      return out;
    } });
    await expect(forking.readAtHead({ address: profile.resolver, abi: SIM_ABI, functionName: 'getBytes32Property', args: [profile.issuer, profile.predicate] })).rejects.toThrow('head_not_canonical');
    sim.s.fork = false;
    expect(await port.readAtHead({ address: profile.resolver, abi: SIM_ABI, functionName: 'getNonce', args: [profile.issuer, 0n] })).toBe(4n);
  });

  it('answers two questions asked at the same moment from one call to the service, and keeps nothing afterwards (spec 466)', async () => {
    const sim = chainSim(41, 'ep_town', T);
    // A block arrives between two calls to the service: the first call sees the new head, the second reaches an
    // instance that has not caught up. Asked separately, `latest` would be older than `finalized`.
    let calls = 0, behind = 0;
    const finality = { async verifiedHead() {
      const point = await sim.finality.verifiedHead();
      return ++calls === behind && point ? { ...point, height: point.height - 1, hash: sim.hashOf(point.height - 1), stateRoot: sim.hashOf(point.height - 1, 1), timestamp: point.timestamp - 60 } : point;
    } };
    sim.s.times.set(9, T - 60);
    const port = pinnedChainPort({ chainId: 41, epoch: 'ep_town', finality, rpc: sim.rpc });
    behind = 2;
    const [block, tip] = await Promise.all([port.getBlock({ blockTag: 'finalized' }), port.getBlock({ blockTag: 'latest' })]);
    expect(calls).toBe(1);
    expect(tip).toEqual(block);
    // The journal's reader asks both at once: one call, a consistent pair, never `invalid_status_block`.
    calls = 0; behind = 2;
    await expect(createStatusFinalityReader(profile, port, () => (T + 5) * 1000, 1)()).rejects.toThrow('publication_not_final');
    expect(calls).toBe(2);                              // entry, then the exit read that saw the other head
    calls = 0; behind = 2;
    await expect(createStatusFinalityReader(profile, port, () => (T + 5) * 1000)()).resolves.toMatchObject({ block: 10n });
    // Nothing is kept: a question after the answer is a new call, and a failed call is not shared with a later one.
    calls = 0;
    await port.getBlock({ blockTag: 'latest' });
    await port.getBlock({ blockTag: 'latest' });
    expect(calls).toBe(2);
    sim.s.down = true;
    await expect(Promise.all([port.getBlock({ blockTag: 'finalized' }), port.getBlock({ blockTag: 'latest' })])).rejects.toThrow('no_verified_head');
    sim.s.down = false;
    await expect(port.getBlock({ blockTag: 'latest' })).resolves.toMatchObject({ number: 10n });
  });

  it('answers only for the pinned chain', async () => {
    const sim = chainSim(42, 'ep_town', T);
    await expect(pinnedChainPort({ chainId: 41, finality: sim.finality, rpc: sim.rpc }).getChainId()).rejects.toThrow('wrong_chain');
  });
});

describe('a finality source from settings', () => {
  const sim = chainSim(41, 'ep_town', T);
  it('is a service binding or a URL, exactly one', () => {
    expect(() => finalitySource({})).toThrow('finality_binding_invalid');
    expect(() => finalitySource({ binding: sim.finality, url: 'https://finality.example' })).toThrow('finality_binding_invalid');
    expect(() => finalitySource({ url: 'http://finality.example' })).toThrow('finality_binding_invalid');
    expect(() => finalitySource({ url: 'https://finality.example/v1/head' })).toThrow('finality_binding_invalid');
    expect(() => finalitySource({ binding: {} })).toThrow('finality_binding_invalid');
  });
  it('reads GET /v1/head; a 503, a redirect, a malformed head or a throw is no verified head', async () => {
    const head = await sim.finality.verifiedHead();
    const asked: string[] = [];
    const over = (answer: () => Response | Promise<Response>) => finalitySource({ url: 'https://finality.example' }, async (url, init) => { asked.push((init?.method ?? 'GET') + ' ' + url); return answer(); }, { tries: 1, pauseMs: 0 });
    expect(await over(() => Response.json({ head })).verifiedHead()).toEqual(head);
    expect(asked).toEqual(['GET https://finality.example/v1/head']);
    expect(await over(() => Response.json({ head: null }, { status: 503 })).verifiedHead()).toBeNull();
    expect(await over(() => Response.json({ head: { ...head, hash: '0x12' } })).verifiedHead()).toBeNull();
    expect(await over(() => Response.json({ head: { ...head, height: 0 } })).verifiedHead()).toBeNull();
    expect(await over(() => new Response('nope')).verifiedHead()).toBeNull();
    expect(await over(() => { throw Error('down'); }).verifiedHead()).toBeNull();
    expect(await finalitySource({ binding: { verifiedHead: async () => ({ height: 3 }) as never } }).verifiedHead()).toBeNull();
    expect(await finalitySource({ binding: { verifiedHead: async () => { throw Error('rpc'); } } }).verifiedHead()).toBeNull();
  });
  it('asks the service again for its own "no head now", a bounded number of times, and for nothing else', async () => {
    const head = await sim.finality.verifiedHead();
    const quick = { tries: 3, pauseMs: 0 };
    let calls = 0;
    const later = (until: number) => finalitySource({ binding: { verifiedHead: async () => (++calls < until ? null : head) } }, fetch, quick);
    expect(await later(3).verifiedHead()).toEqual(head);
    expect(calls).toBe(3);
    calls = 0;
    expect(await later(4).verifiedHead()).toBeNull();
    expect(calls).toBe(3);
    let asked = 0;
    const over = (answer: () => Response) => finalitySource({ url: 'https://finality.example' }, async () => { asked++; return answer(); }, quick);
    expect(await over(() => (asked < 2 ? Response.json({ head: null }, { status: 503 }) : Response.json({ head }))).verifiedHead()).toEqual(head);
    expect(asked).toBe(2);
    // A malformed answer, another status and a thrown call are one call each.
    for (const answer of [() => Response.json({ head: { ...head, hash: '0x12' } }), () => new Response(null, { status: 500 }), () => { throw Error('down'); }]) {
      asked = 0;
      expect(await over(answer).verifiedHead()).toBeNull();
      expect(asked).toBe(1);
    }
    expect(() => finalitySource({ binding: sim.finality }, fetch, { tries: 0, pauseMs: 0 })).toThrow('finality_binding_invalid');
    expect(() => finalitySource({ binding: sim.finality }, fetch, { tries: 6, pauseMs: 0 })).toThrow('finality_binding_invalid');
  });
  it('the copied adapter passes a numbered read to the caller’s own reader unchanged', async () => {
    const own = { getBlock: async (input: { blockNumber: bigint }) => ({ number: input.blockNumber, hash: sim.hashOf(Number(input.blockNumber)), timestamp: BigInt(T), extra: 'kept' }) };
    expect(await verifiedBlockReader(sim.finality, own).getBlock({ blockNumber: 7n })).toMatchObject({ number: 7n, extra: 'kept' });
  });
  it('a JSON-RPC error never carries the reader’s address', async () => {
    const rpc = jsonRpc('https://reader.example/token-in-path', async (_url, init) => rpcResponse(chainSim(41, 'e', T), { ...init, body: JSON.stringify({ id: 1, method: 'eth_nope', params: [] }) }));
    const error = await rpc('eth_nope', []).catch((e: Error) => e.message);
    expect(error).toBe('chain_reader_refused');
    const down = await jsonRpc('https://reader.example/token-in-path', async () => { throw Error('connect https://reader.example/token-in-path'); })('eth_chainId', []).catch((e: Error) => e.message);
    expect(down).toBe('chain_reader_unavailable');
    expect(() => jsonRpc('http://reader.example')).toThrow('chain_reader_invalid');
  });
});
