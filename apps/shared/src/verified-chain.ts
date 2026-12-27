// CHAIN PORTS WITH VERIFIED FINALITY (Ring 0 spec 465 §6.2.1, §6.2.3; docs/runbooks/connect-credential-acts.md).
// Shared: the issuer host in the vault Worker, the issuer agent's sender in the runtime and the operator's revision
// broker read a chain through this one port.
//
// Neither the town chain nor AP Commons serves the `finalized` block tag: both are Besu QBFT and answer JSON-RPC
// -39001. The journal (issuer-publication-journal.ts) and the observer's verifier (issuer-publication-observer.ts) ask
// a chain PORT for `getBlock({ blockTag: 'finalized' | 'latest' })`. This file is that port over a finality service:
//
//   - both tags are the service's verified head, which the port's own node must hold at that height; two questions
//     asked at the same moment are one call to the service and get one head;
//   - every contract and code read is pinned to that block's HASH (EIP-1898, `requireCanonical: true`), never to a
//     number alone and never to a tag;
//   - a read at a block this port did not itself hand out as a verified head is refused;
//   - `null` from the service is a failed read. Nothing here falls back to `latest`.
//
// No `eth_getLogs`. The methods used are `eth_chainId`, `eth_getBlockByNumber`, `eth_call` and `eth_getCode`.
import { timeCall } from './call-times.js';
import { decodeFunctionResult, encodeFunctionData, type Abi, type Address, type Hex as ViemHex } from 'viem';

// ── The finality service's call contract and its block-tag adapter ──────────────────────────────────────────────
// COPIED, unchanged in behaviour, from ap-town `apps/town-finality/src/adapter.ts` (the town chain's verified
// finality reader; that file imports nothing so that another repository can copy it). The federation's Commons
// reader (ap-federation `apps/federated-email/src/commons-finality-worker.ts`) has the same `verifiedHead()`.
//
//   service binding   env.<BINDING>.verifiedHead(): Promise<Checkpoint | null>
//   HTTP              GET /v1/head → 200 { head: Checkpoint } | 503 { head: null }
//
// A `Checkpoint` is the chain's head block, returned only when the service has itself checked the QBFT commit seals
// from its pinned checkpoint to that block. A QBFT block is final when it is sealed, so the verified head is both the
// latest and the finalized block.
export type Hex = `0x${string}`;
export interface Checkpoint {
  /** The block number. */
  height: number;
  hash: Hex;
  stateRoot: Hex;
  /** The block time, unix seconds. */
  timestamp: number;
  /** The chain deployment the block belongs to. */
  epoch: string;
}
export interface Finality { verifiedHead(): Promise<Checkpoint | null> }
export interface FinalBlock { number: bigint; hash: Hex; stateRoot: Hex; timestamp: bigint }
export interface NumberedBlockReader {
  getBlock(input: { blockNumber: bigint }): Promise<{ number: bigint | null; hash: Hex | null; stateRoot?: Hex; timestamp: bigint }>;
}

/**
 * `getBlock({ blockTag: 'finalized' | 'latest' })` answered from `verifiedHead()`. Both tags give the verified head.
 * The caller's own reader must hold the same block at that height (hash, state root and time), so the caller's
 * contract reads and the verified block are one chain; `{ blockNumber }` goes to the caller's reader unchanged.
 * Throws `no_verified_head` or `reader_disagrees`.
 */
export function verifiedBlockReader<R extends NumberedBlockReader>(finality: Finality, reader: R, expectedEpoch?: string) {
  async function head(): Promise<FinalBlock> {
    const point = await finality.verifiedHead();
    if (!point || !Number.isSafeInteger(point.height) || point.height < 1 || (expectedEpoch !== undefined && point.epoch !== expectedEpoch)) throw Error('no_verified_head');
    const number = BigInt(point.height);
    const own = await reader.getBlock({ blockNumber: number });
    if (own.number !== number || own.hash !== point.hash || own.timestamp !== BigInt(point.timestamp) ||
        (own.stateRoot !== undefined && own.stateRoot !== point.stateRoot)) throw Error('reader_disagrees');
    return { number, hash: point.hash, stateRoot: point.stateRoot, timestamp: BigInt(point.timestamp) };
  }
  return {
    getBlock(input: { blockTag: 'finalized' | 'latest' } | { blockNumber: bigint }): Promise<FinalBlock | Awaited<ReturnType<R['getBlock']>>> {
      return 'blockNumber' in input ? (reader.getBlock(input) as Promise<Awaited<ReturnType<R['getBlock']>>>) : head();
    },
  };
}
// ── end of the copied adapter ───────────────────────────────────────────────────────────────────────────────────

const hash32 = (v: unknown): v is Hex => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const checkpoint = (v: unknown): Checkpoint | null => {
  const p = v as Checkpoint | null;
  return p && typeof p === 'object' && Number.isSafeInteger(p.height) && p.height >= 1 && hash32(p.hash) && hash32(p.stateRoot) &&
    Number.isSafeInteger(p.timestamp) && p.timestamp > 0 && typeof p.epoch === 'string' && p.epoch.length > 0 && p.epoch.length <= 128
    ? { height: p.height, hash: p.hash, stateRoot: p.stateRoot, timestamp: p.timestamp, epoch: p.epoch } : null;
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

// Why a finality source gave no head, for the operator's log. The answer stays `null` either way. The finality
// service's address is public and a binding has none; an error's text is cut and carries no request of ours.
function said(point: Checkpoint | null, word: string, error?: unknown): Checkpoint | null {
  if (!point) console.warn(JSON.stringify({ kind: 'finality_source_no_head', word,
    ...(error === undefined ? {} : { error: (error instanceof Error ? error.name + ': ' + error.message : String(error)).slice(0, 200) }) }));
  return point;
}

/**
 * One finality source from an installation's settings: a service binding with `verifiedHead()`, or the HTTP form
 * (`GET <url>/v1/head`). Exactly one must be set. Whatever the service answers is checked for shape; anything that is
 * not a well-formed checkpoint, a non-200 answer, a redirect or a thrown call is `null`: no verified head now.
 *
 * THE SAME QUESTION, ASKED AGAIN. The service answers "no head now" (`null`, HTTP 503) whenever a block arrives while
 * it is checking seals: it serves no partial catch-up. That happens once per block, so a caller whose work crosses a
 * block boundary would fail there every time. The service's own "no head now" is therefore asked again, at most
 * `tries` times in all, `pauseMs` apart. It is the same call to the same service: a malformed answer, another status,
 * a redirect and a thrown call are not asked again, and nothing else is ever read in its place.
 */
export function finalitySource(setting: { binding?: Partial<Finality> | null; url?: string | null }, send: Fetch = fetch,
  again: { tries: number; pauseMs: number } = { tries: 3, pauseMs: 300 }): Finality {
  const binding = setting.binding && typeof setting.binding.verifiedHead === 'function' ? setting.binding : null;
  const url = typeof setting.url === 'string' && setting.url.trim() ? setting.url.trim().replace(/\/$/, '') : null;
  if ((binding ? 1 : 0) + (url ? 1 : 0) !== 1) throw Error('finality_binding_invalid');
  if (url && (!url.startsWith('https://') || new URL(url).origin !== url)) throw Error('finality_binding_invalid');
  if (!Number.isSafeInteger(again.tries) || again.tries < 1 || again.tries > 5 || !(again.pauseMs >= 0) || again.pauseMs > 2_000) throw Error('finality_binding_invalid');
  /** One call. `'later'` is the service's own "no head now"; `null` is every other failed read. */
  async function once(): Promise<Checkpoint | 'later' | null> {
    try {
      if (binding) {
        // Invoked on the bound service so Cloudflare RPC keeps its receiver.
        const answer: unknown = await timeCall('finality/head', async () => binding.verifiedHead!());
        return answer === null ? 'later' : said(checkpoint(answer), 'no_well_formed_head');
      }
      const r = await send(url + '/v1/head', { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (r.status === 503 && !r.redirected) return 'later';
      if (r.status !== 200 || r.redirected) return said(null, 'status_' + r.status);
      return said(checkpoint((await r.json() as { head?: unknown })?.head), 'no_well_formed_head');
    } catch (e) { return said(null, 'call_failed', e); }
  }
  return {
    async verifiedHead() {
      for (let attempt = 1; ; attempt++) {
        const answer = await once();
        if (answer !== 'later') return answer;
        if (attempt >= again.tries) return said(null, 'no_head_now');
        await new Promise((resolve) => setTimeout(resolve, again.pauseMs));
      }
    },
  };
}

/** One JSON-RPC call to the installation's own reader. A transport error, an RPC error or no result is a throw. */
export type Rpc = (method: string, params: readonly unknown[]) => Promise<unknown>;
export function jsonRpc(url: string, send: Fetch = fetch): Rpc {
  if (!/^https:\/\//.test(url)) throw Error('chain_reader_invalid');
  let id = 0;
  return async (method, params) => {
    let r: Response;
    // The reader's address can carry a read token, so no error from here carries the address or the answer.
    try { r = await send(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(15_000) }); }
    catch { throw Error('chain_reader_unavailable'); }
    if (r.status !== 200 || r.redirected) throw Error('chain_reader_unavailable');
    const out = await r.json().catch(() => null) as { result?: unknown; error?: unknown } | null;
    if (!out || out.error !== undefined || out.result === undefined || out.result === null) throw Error('chain_reader_refused');
    return out.result;
  };
}

const quantity = (v: unknown): bigint => {
  if (typeof v !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(v)) throw Error('chain_reader_refused');
  return BigInt(v);
};
const data = (v: unknown): ViemHex => {
  if (typeof v !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(v)) throw Error('chain_reader_refused');
  return v as ViemHex;
};

export interface PinnedChainOptions {
  chainId: number;
  finality: Finality;
  rpc: Rpc;
  /** The chain deployment the finality service must name; another epoch is no verified head. */
  epoch?: string;
}

/**
 * The chain port the journal, the submitter and the observer's verifier are given. It has the shape of the viem
 * client they were written against, with these differences:
 *   getBlock({ blockTag })      the finality service's verified head, held by this reader at the same height;
 *   getBlock({ blockNumber })   this reader's block at that height (the callers' exit comparison: still canonical?);
 *   readContract / getCode      `blockNumber` must be a verified head this port handed out; the read goes to the
 *                               node pinned to that block's hash. Any other number is `unpinned_read`.
 */
export function pinnedChainPort(options: PinnedChainOptions) {
  const { chainId, finality, rpc, epoch } = options;
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw Error('chain_reader_invalid');
  // Verified heads handed out, newest last. A read names one of these by number; the hash is what is sent.
  const pinned = new Map<bigint, Hex>();
  const numbered = {
    async getBlock(input: { blockNumber: bigint }) {
      const b = await rpc('eth_getBlockByNumber', ['0x' + input.blockNumber.toString(16), false]) as Record<string, unknown>;
      if (!b || typeof b !== 'object' || !hash32(b.hash) || !hash32(b.stateRoot)) throw Error('chain_reader_refused');
      return { number: quantity(b.number), hash: b.hash, stateRoot: b.stateRoot, timestamp: quantity(b.timestamp) };
    },
  };
  // SENT WITH THE HEAD (spec 466 L49). A read at the head was sent only after this reader had confirmed it holds that
  // block, though its question was complete the moment the finality service named the hash. Both now travel together:
  // one crossing instead of two. The same read, pinned to the same hash. Its answer is given to nobody until the block
  // is confirmed (`at` refuses a height that is not), and an answer at a fixed block cannot change, so it is asked once.
  type Read = { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] };
  const answers = new Map<string, Promise<ViemHex>>();
  const standing: Read[] = [];
  const paramsOf = (input: Read) => ({ abi: input.abi as Abi, functionName: input.functionName, args: input.args ?? [] });
  const ask = (input: Read, pin: { blockHash: Hex; requireCanonical: boolean }): Promise<ViemHex> => {
    const question = encodeFunctionData(paramsOf(input));
    const key = [pin.blockHash, input.address.toLowerCase(), question].join(':');
    let answer = answers.get(key);
    if (!answer) {
      answer = rpc('eth_call', [{ to: input.address, data: question }, pin]).then(data);
      answers.set(key, answer);
      // A failed read is met by whoever asked for it, and is never kept.
      answer.catch(() => { answers.delete(key); });
      while (answers.size > 32) answers.delete(answers.keys().next().value!);
    }
    return answer;
  };
  let named: Promise<Checkpoint | null> | null = null;
  const verified = verifiedBlockReader({
    verifiedHead() {
      const point = named = finality.verifiedHead();
      point.then((p) => { if (p && hash32(p.hash)) for (const read of standing) void ask(read, { blockHash: p.hash, requireCanonical: true }).catch(() => undefined); }).catch(() => undefined);
      return point;
    },
  }, numbered, epoch);
  const at = (blockNumber: bigint) => {
    const blockHash = pinned.get(blockNumber);
    if (!blockHash) throw Error('unpinned_read');
    return { blockHash, requireCanonical: true };
  };
  // ONE QUESTION AT A TIME (spec 466 §3.1). `finalized` and `latest` are the same question here, and the callers
  // ask both at once. Two calls to the finality service that straddle a new block answer two different heads, and the
  // one named `latest` can be the older: the callers then refuse the pair as inconsistent, which says nothing about
  // the chain. Questions that arrive while one is in flight share its answer. Nothing is kept once it has answered:
  // the next question is a new call.
  let asking: Promise<FinalBlock> | null = null;
  function head(): Promise<FinalBlock> {
    asking ??= (async () => {
      try {
        const block = await verified.getBlock({ blockTag: 'finalized' }) as FinalBlock;
        pinned.delete(block.number);
        pinned.set(block.number, block.hash);
        while (pinned.size > 16) pinned.delete(pinned.keys().next().value!);
        return block;
      } finally { asking = null; }
    })();
    return asking;
  }
  // `any`: the callers' ports each name their own ABI and result type; the decoded value is theirs to check.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function call(input: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[]; blockNumber: bigint }): Promise<any> {
    const out = await ask(input, at(input.blockNumber));
    return decodeFunctionResult({ ...paramsOf(input), data: out });
  }
  return {
    async getChainId(): Promise<number> {
      const id = Number(quantity(await rpc('eth_chainId', [])));
      // The pinned chain or nothing: a reader for another chain answers no question here.
      if (id !== chainId) throw Error('wrong_chain');
      return id;
    },
    getBlock(input: { blockTag: 'finalized' | 'latest' } | { blockNumber: bigint }): Promise<FinalBlock> {
      return 'blockNumber' in input ? numbered.getBlock(input) : head();
    },
    readContract: call,
    /** A read this port's owner makes at every head: sent beside the head from now on. It decides nothing. */
    ahead(read: Read): void { if (standing.length < 8) standing.push(read); },
    async getCode(input: { address: Address; blockNumber: bigint }): Promise<ViemHex | undefined> {
      const code = data(await rpc('eth_getCode', [input.address, at(input.blockNumber)]));
      return code === '0x' ? undefined : code;
    },
    /**
     * One contract read at the verified head, for a caller that has no block of its own in hand (the custody rule,
     * the account nonce). Entry and exit: the head is taken first, the read is pinned to its hash, and afterwards
     * this reader must still hold that block at that height.
     */
    async readAtHead<T = unknown>(input: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<T> {
      const taking = head();
      void named?.then((p) => p && hash32(p.hash) ? ask(input, { blockHash: p.hash, requireCanonical: true }) : undefined).catch(() => undefined);
      const block = await taking;
      const out = await call({ ...input, blockNumber: block.number });
      if ((await numbered.getBlock({ blockNumber: block.number })).hash !== block.hash) throw Error('head_not_canonical');
      return out as T;
    },
  };
}
export type PinnedChainPort = ReturnType<typeof pinnedChainPort>;
