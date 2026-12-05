import { classifyReadFailure, createViemChainProvider } from '@agenticprimitives/chain-state-viem';
// Review follow-ups 1 and 2 (w2): the guards of the epoch-less rule that no other suite pinned.
//   - an address with NO CODE is never "epoch-less" (code-presence guard in the readContract wrapper);
//   - a revert that CARRIES DATA is "unavailable" (a function that exists and refused);
//   - JSON-RPC -32603 "gas required exceeds allowance" is "unavailable", never "no epoch".
// Each goes red when its guard is removed (mutations are listed in the fix report).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicClient, http, parseAbi, type Address } from 'viem';
import { createEpochlessLedger, epochlessAwareProvider } from '@ap-home/shared/epochless-accounts';

const ACCOUNT = '0x9ee4ef0e0000000000000000000000000000a1a5' as Address;
const ABI = parseAbi(['function custodyEpoch() view returns (uint256)']);
const PROXY_CODE = '0x363d3d373d3d3d363d738691bfe5cd0bf532050e27d4ff0cd1f82d1ae9a7' + '5af43d82803e903d91602b57fd5bf3';

type Answer = { error: { code: number; message: string; data?: string } } | { result: string };
function rpcWith(opts: { code: string; call: Answer }) {
  vi.stubGlobal('fetch', async (_u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body);
    const one = (r: { id: number; method: string }) => {
      if (r.method === 'eth_getCode') return { jsonrpc: '2.0', id: r.id, result: opts.code };
      if (r.method === 'eth_getBlockByNumber') return { jsonrpc: '2.0', id: r.id, result: { number: '0x10', hash: '0x' + 'ab'.repeat(32) } };
      if (r.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: r.id, result: '0x10' };
      if (r.method === 'eth_call') return { jsonrpc: '2.0', id: r.id, ...opts.call };
      return { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'unexpected ' + r.method } };
    };
    const body = Array.isArray(req) ? req.map(one) : one(req);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return createPublicClient({ transport: http('http://rpc.test') });
}
afterEach(() => { vi.unstubAllGlobals(); });

/** The way chain-state-viem's provider reads: getCode at a pinned block, then custodyEpoch() at the same block. */
async function readEpoch(call: Answer, code = PROXY_CODE, allow = true) {
  const raw = rpcWith({ code, call });
  const ledger = createEpochlessLedger();
  const provider = epochlessAwareProvider(createViemChainProvider({
    source: 'test', client: raw as never, delegationManager: ACCOUNT, universalSignatureValidator: ACCOUNT,
  }), { allow, ledger, log: () => {} });
  const outcome = await provider.readCustodyEpoch(ACCOUNT)
    .then(({ value }) => ({ v: value.custodyEpoch }), (error) => ({ error }));
  return { outcome, ledger };
}
const classify = async (call: Answer) => {
  const raw = rpcWith({ code: PROXY_CODE, call });
  try { await raw.readContract({ address: ACCOUNT, abi: ABI, functionName: 'custodyEpoch' }); } catch (e) { const kind = classifyReadFailure(e); return kind === 'empty-revert' || kind === 'zero-data' ? 'no-epoch' : 'unavailable'; }
  throw new Error('no failure');
};

describe('code-presence guard: an address with no code is never epoch-less', () => {
  const EMPTY_REVERT: Answer = { error: { code: 3, message: 'Execution reverted', data: '0x' } };
  it('a contract whose custodyEpoch() reverts empty IS served as epoch 0 (the positive control)', async () => {
    const { outcome, ledger } = await readEpoch(EMPTY_REVERT);
    expect(outcome).toEqual({ v: 0n });
    expect(ledger.isServedEpochless(ACCOUNT)).toBe(true);
  });
  it('an address with NO CODE that answers the same way is NOT epoch-less: the account has no epoch and nothing is noted', async () => {
    const { outcome, ledger } = await readEpoch(EMPTY_REVERT, '0x');
    expect(outcome).toEqual({ v: null });
    expect(ledger.isServedEpochless(ACCOUNT)).toBe(false);
    expect(ledger.isRefusedEpochless(ACCOUNT)).toBe(false);
  });
  it('an EIP-7702 delegated EOA (designator code) is not epoch-less either', async () => {
    const { outcome, ledger } = await readEpoch(EMPTY_REVERT, '0xef01008691bfe5cd0bf532050e27d4ff0cd1f82d1ae9a7');
    expect(outcome).toEqual({ v: null });
    expect(ledger.isServedEpochless(ACCOUNT)).toBe(false);
  });
});

describe('classifier: what is "unavailable"', () => {
  it('empty revert is no-epoch', async () => { expect(await classify({ error: { code: 3, message: 'Execution reverted', data: '0x' } })).toBe('no-epoch'); });
  it('a revert WITH data (Error(string): a function that exists and refused) is unavailable', async () => {
    const data = '0x08c379a0' + '20'.padStart(64, '0') + '05'.padStart(64, '0') + Buffer.from('nope!').toString('hex').padEnd(64, '0');
    expect(await classify({ error: { code: 3, message: 'execution reverted: nope!', data } })).toBe('unavailable');
  });
  it('a revert with a custom-error selector is unavailable', async () => {
    expect(await classify({ error: { code: 3, message: 'execution reverted', data: '0xdeadbeef' } })).toBe('unavailable');
  });
  it('-32603 "gas required exceeds allowance" is unavailable, never no-epoch (follow-up 2)', async () => {
    expect(await classify({ error: { code: -32603, message: 'gas required exceeds allowance (50000000)' } })).toBe('unavailable');
  });
  it('-32000 "gas required exceeds allowance" is unavailable', async () => {
    expect(await classify({ error: { code: -32000, message: 'gas required exceeds allowance (50000000)' } })).toBe('unavailable');
  });
  it('-32603 "execution reverted" with no data stays no-epoch (the shape some nodes use for an empty revert)', async () => {
    expect(await classify({ error: { code: -32603, message: 'execution reverted' } })).toBe('no-epoch');
  });
  it('-32603 "internal error" and a rate limit are unavailable', async () => {
    expect(await classify({ error: { code: -32603, message: 'internal error' } })).toBe('unavailable');
    expect(await classify({ error: { code: -32005, message: 'rate limit exceeded' } })).toBe('unavailable');
  });
  it('through the wrapper: a revert with data on a contract throws, and the account is not noted', async () => {
    const { outcome, ledger } = await readEpoch({ error: { code: 3, message: 'execution reverted', data: '0xdeadbeef' } });
    expect(outcome).toHaveProperty('error');
    expect(ledger.isServedEpochless(ACCOUNT)).toBe(false);
  });
  it('through the wrapper: gas-exceeds-allowance on a contract throws, and the account is not noted', async () => {
    const { outcome, ledger } = await readEpoch({ error: { code: -32603, message: 'gas required exceeds allowance (50000000)' } });
    expect(outcome).toHaveProperty('error');
    expect(ledger.isServedEpochless(ACCOUNT)).toBe(false);
  });
});
