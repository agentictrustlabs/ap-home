// F4 — the REAL `verifyDelegation` over the REAL Ring 0 reader (verifyLiveDelegation, hashDelegation,
// observedDelegationChecks, the chain-state viem provider, the USV call encoding). The ONLY stand-in is the
// JSON-RPC transport (`fetch`): answers are derived from a table of on-chain facts keyed by method + `to` +
// selector. The delegator's `isValidSig` answer is DERIVED by recovering the signature over the digest the caller
// actually sent (so a wrong signature / tampered caveat genuinely fails); a `0x03` grant is answered from the
// account's approved-hash set.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { toFunctionSelector, decodeFunctionData, encodeFunctionResult, parseAbi, recoverAddress, hashMessage, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildCaveat, encodeTimestampTerms, hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { verifyDelegation, type IncomingDelegation } from './verify-delegation';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';

const RPC = 'http://chain.test';
const SA = '0x00000000000000000000000000000000000000a1' as const;
const DELEGATE = '0x00000000000000000000000000000000000000b2' as const;
const AUTH = `0x${'ff'.repeat(32)}` as Hex;
const key = privateKeyToAccount(generatePrivateKey());

const ABI = parseAbi([
  'function isValidSig(address signer, bytes32 hash, bytes sig) view returns (bool)',
  'function isRevoked(bytes32 delegationHash) view returns (bool)',
  'function custodyEpoch() view returns (uint64)',
]);

interface World { revoked: Set<string>; approved: Set<string>; deployed: boolean; down: boolean }
let world: World;
let calls: { method: string; to?: string; selector?: string }[];

async function sigValid(signer: string, hash: Hex, sig: Hex): Promise<boolean> {
  if (signer.toLowerCase() !== SA) return false;
  if (sig.toLowerCase() === '0x03') return world.approved.has(hash.toLowerCase()); // the account's approved-hash registry
  for (const h of [hash, hashMessage({ raw: hash })]) {
    try { if ((await recoverAddress({ hash: h, signature: sig })).toLowerCase() === key.address.toLowerCase()) return true; } catch { /* next */ }
  }
  return false;
}

async function answer(q: { id: number; method: string; params: any[] }) {
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: q.id, result });
  const rec = { method: q.method } as (typeof calls)[number];
  calls.push(rec);
  if (world.down) return { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: 'rpc unavailable' } };
  switch (q.method) {
    case 'eth_chainId': return ok(`0x${CHAIN_ID.toString(16)}`);
    case 'eth_blockNumber': return ok('0x10');
    case 'eth_getBlockByNumber': return ok({
      number: '0x10', hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x65000000', nonce: '0x0000000000000000',
      difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: `0x${'00'.repeat(20)}`, extraData: '0x', baseFeePerGas: '0x1',
      logsBloom: `0x${'00'.repeat(256)}`, receiptsRoot: `0x${'00'.repeat(32)}`, stateRoot: `0x${'00'.repeat(32)}`, transactionsRoot: `0x${'00'.repeat(32)}`,
      sha3Uncles: `0x${'00'.repeat(32)}`, size: '0x100', totalDifficulty: '0x0', uncles: [], transactions: [], mixHash: `0x${'00'.repeat(32)}`,
    });
    case 'eth_getCode': {
      rec.to = String(q.params[0]).toLowerCase();
      return ok(rec.to === SA && world.deployed ? '0x6080604052' : '0x');
    }
    case 'eth_call': {
      const tx = q.params[0] as { to: string; data?: Hex; input?: Hex };
      const data = (tx.data ?? tx.input) as Hex;
      rec.to = tx.to.toLowerCase(); rec.selector = data.slice(0, 10);
      const d = decodeFunctionData({ abi: ABI, data });
      if (d.functionName === 'custodyEpoch' && rec.to === SA) // the reader keys every observation by the account's custody epoch
        return ok(encodeFunctionResult({ abi: ABI, functionName: 'custodyEpoch', result: 1n }));
      if (d.functionName === 'isRevoked' && rec.to === CONTRACTS.delegationManager.toLowerCase())
        return ok(encodeFunctionResult({ abi: ABI, functionName: 'isRevoked', result: world.revoked.has(String(d.args[0]).toLowerCase()) }));
      if (d.functionName === 'isValidSig' && rec.to === CONTRACTS.universalSignatureValidator.toLowerCase()) {
        const [signer, hash, sig] = d.args as [string, Hex, Hex];
        return ok(encodeFunctionResult({ abi: ABI, functionName: 'isValidSig', result: await sigValid(signer, hash, sig) }));
      }
      return { jsonrpc: '2.0', id: q.id, error: { code: 3, message: `execution reverted: unexpected call ${rec.to} ${rec.selector}`, data: '0x' } };
    }
    default: return { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: `no ${q.method}` } };
  }
}

beforeEach(() => {
  world = { revoked: new Set(), approved: new Set(), deployed: true, down: false };
  calls = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(RPC)) throw new Error(`no network for ${url}`);
    const body = JSON.parse(String(init?.body ?? 'null'));
    const out = Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body);
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const now = () => Math.floor(Date.now() / 1000);
const caveats = (from: number, until: number) => [
  { enforcer: CONTRACTS.timestampEnforcer, terms: encodeTimestampTerms(from, until), args: '0x' as Hex },
];
const toDelegation = (w: IncomingDelegation): Delegation => ({
  delegator: w.delegator, delegate: w.delegate, authority: w.authority,
  caveats: w.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: (c.args ?? '0x') as Hex })), salt: BigInt(w.salt), signature: w.signature,
});
const digestOf = (w: IncomingDelegation) => hashDelegation(toDelegation(w), CHAIN_ID, CONTRACTS.delegationManager);

/** A delegation really signed by the custodian key over the real digest. */
async function signed(over: { from?: number; until?: number; salt?: string } = {}): Promise<IncomingDelegation> {
  const w: IncomingDelegation = {
    delegator: SA, delegate: DELEGATE, authority: AUTH, salt: over.salt ?? '7',
    caveats: caveats(over.from ?? now() - 60, over.until ?? now() + 3600), signature: '0x',
  };
  w.signature = await key.sign({ hash: digestOf(w) });
  return w;
}
const run = (w: IncomingDelegation) => verifyDelegation({ RPC_URL: RPC }, w);

describe('verifyDelegation — ordinary delegation signed by a real custodian key', () => {
  it('valid, in window, unrevoked → ok with the canonical digest', async () => {
    const w = await signed();
    const r = await run(w);
    expect(r).toEqual({ ok: true, digest: digestOf(w) });
    // the reads the reader actually made: getCode(SA), custodyEpoch() on SA, isRevoked on the DelegationManager, isValidSig on the USV
    const eth = calls.filter((c) => c.method === 'eth_call').map((c) => `${c.to}:${c.selector}`);
    expect(eth).toContain(`${CONTRACTS.delegationManager.toLowerCase()}:${toFunctionSelector(ABI[1])}`);
    expect(eth).toContain(`${CONTRACTS.universalSignatureValidator.toLowerCase()}:${toFunctionSelector(ABI[0])}`);
  });

  it('twin: a tampered caveat (signature no longer matches the digest) → not ok', async () => {
    const w = await signed();
    w.caveats = caveats(now() - 60, now() + 999_999); // widened window after signing
    const r = await run(w);
    expect(r.ok).toBe(false);
  });

  it('twin: a tampered salt → not ok', async () => {
    const w = await signed();
    expect((await run({ ...w, salt: '8' })).ok).toBe(false);
  });

  it('twin: signed by a key that is not the custodian → not ok', async () => {
    const w = await signed();
    w.signature = await privateKeyToAccount(generatePrivateKey()).sign({ hash: digestOf(w) });
    expect((await run(w)).ok).toBe(false);
  });

  it('twin: revoked on chain → not ok', async () => {
    const w = await signed();
    world.revoked.add(digestOf(w).toLowerCase());
    const r = await run(w);
    expect(r.ok).toBe(false);
  });

  it('twin: timestamp window expired → not ok', async () => {
    const r = await run(await signed({ from: now() - 7200, until: now() - 3600 }));
    expect(r.ok).toBe(false);
  });

  it('twin: window not yet open → not ok', async () => {
    expect((await run(await signed({ from: now() + 3600, until: now() + 7200 }))).ok).toBe(false);
  });
});

describe('verifyDelegation — 0x03 approved-hash grant (read through USV isValidSig with sig 0x03)', () => {
  const grant = (): IncomingDelegation => {
    const w: IncomingDelegation = { delegator: SA, delegate: DELEGATE, authority: AUTH, salt: '9', caveats: caveats(now() - 60, now() + 3600), signature: '0x03' };
    return w;
  };

  it('the account pre-approved the digest → ok', async () => {
    const w = grant();
    world.approved.add(digestOf(w).toLowerCase());
    expect(await run(w)).toEqual({ ok: true, digest: digestOf(w) });
  });

  it('twin: the digest is NOT approved → not ok', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const p = run(grant());
    await vi.runAllTimersAsync();
    expect((await p).ok).toBe(false);
  });

  it('twin: a different digest was approved (tampered salt) → not ok', async () => {
    const w = grant();
    world.approved.add(digestOf(w).toLowerCase());
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const p = run({ ...w, salt: '10' });
    await vi.runAllTimersAsync();
    expect((await p).ok).toBe(false);
  });
});

describe('verifyDelegation — an unreadable chain is never ok', () => {
  it('RPC errors on every call → not ok', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const w = await signed();
    world.down = true;
    // an unreadable chain may surface as a refusal or a throw — never as ok
    const p = run(w).then((r) => r.ok, () => false);
    await vi.runAllTimersAsync();
    expect(await p).toBe(false);
  });

  it('twin: the delegator account is not deployed → not ok', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const w = await signed();
    world.deployed = false;
    const p = run(w);
    await vi.runAllTimersAsync();
    expect((await p).ok).toBe(false);
  });
});
