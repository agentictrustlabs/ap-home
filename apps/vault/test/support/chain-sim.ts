// A small chain for tests: JSON-RPC answers and a finality service over one in-memory chain. It records every call,
// so a test can require that a read named a block by hash, or that nothing was asked at all.
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from 'viem';

export const SIM_ABI = parseAbi([
  'function getBytes32Property(address agent, bytes32 predicate) view returns (bytes32)',
  'function setBytes32Property(address agent, bytes32 predicate, bytes32 value)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function isCustodian(address account) view returns (bool)',
  'function hasPasskey(bytes32 credentialIdDigest) view returns (bool)',
  'function isValidSignature(bytes32 digest, bytes signature) view returns (bytes4)',
]);
const ZERO = ('0x' + '0'.repeat(64)) as Hex;
const hex = (n: number | bigint) => '0x' + n.toString(16);

export function chainSim(chainId: number, epoch: string, startSeconds: number) {
  const s = {
    chainId, epoch, height: 10, times: new Map<number, number>([[10, startSeconds]]), nonce: 4n,
    commitments: [{ height: 0, value: ZERO }], custodians: new Set<string>(),
    /** Accounts with no code at any block yet (lowercase): deployed in a block the finality service has not reached. */
    undeployed: new Set<string>(),
    /** When set, the finality service has no verified head. */
    down: false,
    /** When set, the node holds another block at the head's height than the finality service proved. */
    fork: false,
    calls: [] as { method: string; params: readonly unknown[] }[],
  };
  const hashOf = (n: number, salt = 0) => ('0x' + (BigInt(chainId) * 1_000_000_007n + BigInt(n) + BigInt(salt) * 7919n).toString(16).padStart(64, '0')) as Hex;
  const timeOf = (n: number) => s.times.get(n) ?? s.times.get(10)!;
  const heightOf = (blockHash: unknown) => { for (let n = s.height; n >= 0; n--) if (hashOf(n) === blockHash) return n; throw Error('unknown block'); };
  const commitmentAt = (n: number) => [...s.commitments].reverse().find((c) => c.height <= n)!.value;
  return {
    s, hashOf,
    advance(seconds: number) { s.height++; s.times.set(s.height, seconds); },
    set(value: Hex, seconds: number) { s.height++; s.times.set(s.height, seconds); s.commitments.push({ height: s.height, value }); s.nonce++; },
    commitment: () => commitmentAt(s.height),
    finality: { async verifiedHead() {
      return s.down ? null : { height: s.height, hash: hashOf(s.height), stateRoot: hashOf(s.height, 1), timestamp: timeOf(s.height), epoch: s.epoch };
    } },
    async rpc(method: string, params: readonly unknown[]): Promise<unknown> {
      s.calls.push({ method, params });
      if (method === 'eth_chainId') return hex(chainId);
      if (method === 'eth_getBlockByNumber') {
        const n = Number(BigInt(params[0] as string));
        if (n > s.height) return null;
        return { number: hex(n), hash: hashOf(n, s.fork && n === s.height ? 3 : 0), stateRoot: hashOf(n, 1), timestamp: hex(timeOf(n)) };
      }
      const at = params[1] as { blockHash?: Hex; requireCanonical?: boolean };
      if (!at || typeof at !== 'object' || at.requireCanonical !== true) throw Error('a read that is not pinned to a block hash');
      const n = heightOf(at.blockHash);
      if (method === 'eth_getCode') return s.undeployed.has(String(params[0]).toLowerCase()) ? '0x' : '0x6080604052';
      if (method === 'eth_call') {
        const call = decodeFunctionData({ abi: SIM_ABI, data: (params[0] as { data: Hex }).data });
        const answer = (result: unknown) => encodeFunctionResult({ abi: SIM_ABI, functionName: call.functionName, result } as never);
        if (call.functionName === 'getBytes32Property') return answer(commitmentAt(n));
        if (call.functionName === 'getNonce') return answer(s.nonce);
        if (call.functionName === 'isCustodian') return answer(s.custodians.has((call.args![0] as string).toLowerCase()));
        if (call.functionName === 'hasPasskey') return answer(false);
        if (call.functionName === 'isValidSignature') return answer('0x1626ba7e');
      }
      throw Error('unexpected ' + method);
    },
  };
}
export type ChainSim = ReturnType<typeof chainSim>;

/** `fetch` for a JSON-RPC address, over a sim. */
export const rpcResponse = async (sim: ChainSim, init?: RequestInit) => {
  const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
  try { return Response.json({ jsonrpc: '2.0', id, result: await sim.rpc(method, params) }); }
  catch (e) { return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: (e as Error).message } }); }
};
