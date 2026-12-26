// ONE ISSUER-KEY READING PER REQUEST, AT A VERIFIED FINAL HEAD (Ring 0 spec 466 §11.4 V3).
//
// "Is this issuing key bound to the issuer agent on chain, anchored, and not revoked — now?" is one question about
// one key. The holder's Credentials page used to ask it once per credential, for every key facet the issuer has
// (also the one that signed nothing on the page), one chain read after another, at the node's latest block.
//
// This file asks it once, for the key facet in use, like this:
//
//   1. take ONE verified final head (`VerifiedHeadSource`);
//   2. send the facts the check needs as ONE JSON-RPC batch, every read pinned to that head's HASH (EIP-1898,
//      `requireCanonical: true`), together with the node's own block at that height (the exit comparison);
//   3. run the SAME check as before (`facetLiveness`: the Smart Agent's ERC-1271 signature over the facet, the anchor
//      row, the content not revoked, the validity window) over a client that answers from those pinned reads.
//
// What is checked does not change, and the reading is stricter than it was: every fact is of one final block.
// A read the check asks for that was not in the batch is made singly AT THE SAME BLOCK: the batch is a way of
// sending reads, never a second source of truth. Anything unreadable is "not live" (fail closed). There is no
// `latest`, no log scan and no other reader to fall back to.
//
// The town chain has no Multicall3 (checked 2026-12-26: no code at 0xcA11…CA11 on chain 3432073), so the batch is
// the JSON-RPC one. The town's gateway counts each call in a batch against the reader's limit, so the saving in
// requests comes from asking once and for one facet; the batch saves the round trips.
import { attestationContentId, attestationRegistryReadAbi } from '@agenticprimitives/attestations';
import { computeFacetHash } from '@agenticprimitives/privacy-credentials';
import { decodeFunctionResult, encodeFunctionData, zeroAddress, zeroHash, type Abi, type Address, type Hex as ViemHex } from 'viem';
import { classifiedSignatureVerifier } from './classified-signature';
import { ISSUER_FACET_CREDENTIAL_TYPE, ISSUER_FACET_SCHEMA_ID, facetAnchor, facetDigestOf, facetLiveness, type EstateIssuerV1, type FacetLiveness } from './estate-issuer';
import type { FinalBlock, Hex } from './verified-chain';

/**
 * WHERE A VERIFIED FINAL HEAD COMES FROM. `pinnedChainPort(...)` (verified-chain.ts) is one: it asks the finality
 * service on each call. A head kept on a clock is another, and fits this same shape; whichever is bound, `head()`
 * either gives a head the finality service verified or throws. It never gives an unverified block.
 */
export interface VerifiedHeadSource { head(): Promise<FinalBlock> }

/** The pinned port as a head source. */
export const headOfPort = (port: { getBlock(input: { blockTag: 'finalized' }): Promise<FinalBlock> }): VerifiedHeadSource =>
  ({ head: () => port.getBlock({ blockTag: 'finalized' }) });

export interface RpcCall { method: string; params: readonly unknown[] }
/** One answer per call, in order. `null` is a call the node refused or did not answer. A transport failure throws. */
export type BatchRpc = (calls: readonly RpcCall[]) => Promise<Array<{ result: unknown } | null>>;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
/** JSON-RPC batches to the installation's own reader. One HTTP request per batch; no error carries the address. */
export function jsonRpcBatch(url: string, send: Fetch = fetch): BatchRpc {
  if (!/^https:\/\//.test(url)) throw Error('chain_reader_invalid');
  let id = 0;
  return async (calls) => {
    if (!calls.length || calls.length > 40) throw Error('chain_reader_invalid');
    const sent = calls.map((c) => ({ jsonrpc: '2.0', id: ++id, method: c.method, params: c.params }));
    let r: Response;
    try { r = await send(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sent), signal: AbortSignal.timeout(15_000) }); }
    catch { throw Error('chain_reader_unavailable'); }
    if (r.status !== 200 || r.redirected) throw Error('chain_reader_unavailable');
    const out = await r.json().catch(() => null) as Array<{ id?: unknown; result?: unknown; error?: unknown }> | null;
    if (!Array.isArray(out)) throw Error('chain_reader_refused');
    // Answers are matched by id, never by position, and an id answered twice is no answer.
    const byId = new Map<unknown, { result?: unknown; error?: unknown } | 'twice'>();
    for (const one of out) byId.set(one?.id, byId.has(one?.id) ? 'twice' : one);
    return sent.map((c) => {
      const a = byId.get(c.id);
      return a && a !== 'twice' && a.error === undefined && a.result !== undefined && a.result !== null ? { result: a.result } : null;
    });
  };
}

const hexData = (v: unknown): ViemHex => {
  if (typeof v !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(v)) throw Error('chain_reader_refused');
  return v as ViemHex;
};
const lc = (v: string) => v.toLowerCase();

/** The contract reads the reading sends ahead: the Smart Agent's ERC-1271 answer and the registry's two reads. */
export const ISSUER_KEY_READ_ABIS = { registry: attestationRegistryReadAbi } as const;
const ERC1271_ABI = [{ type: 'function', name: 'isValidSignature', stateMutability: 'view',
  inputs: [{ name: 'hash', type: 'bytes32' }, { name: 'signature', type: 'bytes' }], outputs: [{ type: 'bytes4' }] }] as const;

/**
 * Reads of ONE block. `prefetch` sends several in one batch; `getCode` and `readContract` answer from what was
 * fetched, and make a single read pinned to the same block for anything else. `reads` counts chain reads made.
 */
export function readsAt(block: Pick<FinalBlock, 'number' | 'hash'>, batch: BatchRpc) {
  const pin = { blockHash: block.hash, requireCanonical: true };
  const kept = new Map<string, Promise<{ result: unknown } | null>>();
  let reads = 0, batches = 0;
  const codeKey = (address: string) => 'code|' + lc(address);
  const callKey = (to: string, data: string) => 'call|' + lc(to) + '|' + lc(data);
  const codeCall = (address: Address): RpcCall => ({ method: 'eth_getCode', params: [address, pin] });
  const ethCall = (to: Address, data: ViemHex): RpcCall => ({ method: 'eth_call', params: [{ to, data }, pin] });
  // Reads asked for in the same turn travel together: `prefetch(...)` and `stillCanonical()` called one after the
  // other are one batch. A read asked for later is its own request, at the same block.
  let queued: Array<{ key: string; call: RpcCall; settle(answer: Promise<{ result: unknown } | null>): void }> = [];
  function flush(): void {
    const now = queued;
    queued = [];
    if (!now.length) return;
    reads += now.length; batches += 1;
    const answers = batch(now.map((e) => e.call));
    // A failed batch is met by whoever reads from it.
    answers.catch(() => undefined);
    now.forEach((e, i) => e.settle(answers.then((all) => all[i] ?? null)));
  }
  function send(entries: Array<{ key: string; call: RpcCall }>): void {
    for (const e of entries) {
      if (kept.has(e.key)) continue;
      let settle!: (answer: Promise<{ result: unknown } | null>) => void;
      const waiting = new Promise<{ result: unknown } | null>((resolve) => { settle = resolve; });
      waiting.catch(() => undefined);
      kept.set(e.key, waiting);
      if (!queued.length) queueMicrotask(flush);
      queued.push({ ...e, settle });
    }
  }
  const answer = async (key: string, call: RpcCall): Promise<unknown> => {
    send([{ key, call }]);
    const got = await kept.get(key)!;
    if (!got) throw Error('chain_reader_refused');
    return got.result;
  };
  return {
    block,
    /** Start these reads now, in one batch. `calls` are contract reads; `codes` are account code reads. */
    prefetch(input: { codes?: readonly Address[]; calls?: ReadonlyArray<{ address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] }> }): void {
      send([
        ...(input.codes ?? []).map((a) => ({ key: codeKey(a), call: codeCall(a) })),
        ...(input.calls ?? []).map((c) => {
          const data = encodeFunctionData({ abi: c.abi as Abi, functionName: c.functionName, args: c.args ?? [] });
          return { key: callKey(c.address, data), call: ethCall(c.address, data) };
        }),
      ]);
    },
    /** The node's own block at this height, sent with the batch: is the pinned block still the canonical one? */
    async stillCanonical(): Promise<boolean> {
      const key = 'block|' + block.number.toString(16);
      try {
        const b = await answer(key, { method: 'eth_getBlockByNumber', params: ['0x' + block.number.toString(16), false] }) as { hash?: unknown } | null;
        return !!b && typeof b === 'object' && b.hash === block.hash;
      } catch { return false; }
    },
    client: {
      async getCode(input: { address: Address }): Promise<ViemHex | undefined> {
        const code = hexData(await answer(codeKey(input.address), codeCall(input.address)));
        return code === '0x' ? undefined : code;
      },
      // `any`: each caller names its own ABI and checks the decoded value itself (as `pinnedChainPort.readContract`).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async readContract(input: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<any> {
        const params = { abi: input.abi as Abi, functionName: input.functionName, args: input.args ?? [] };
        const data = encodeFunctionData(params);
        return decodeFunctionResult({ ...params, data: hexData(await answer(callKey(input.address, data), ethCall(input.address, data))) });
      },
    },
    counts: () => ({ reads, batches }),
  };
}

export interface IssuerKeyReading {
  /** The facet's liveness, or undefined when the issuer has no facet with this key id. */
  liveness: FacetLiveness | undefined;
  /** The verified final block every fact was read at. Absent when no head could be taken. */
  block?: { number: bigint; hash: Hex };
  reads: number;
  batches: number;
}

/**
 * The reading. One facet, one head, one batch. `live: true` only when the unchanged check passes over reads of that
 * one block AND the node still holds that block at that height afterwards.
 */
export async function issuerKeyReading(issuer: EstateIssuerV1, keyId: string, deps: {
  head: VerifiedHeadSource; batch: BatchRpc; nowMs: number; usv?: Address | string | null;
}): Promise<IssuerKeyReading> {
  const entry = issuer.facets.find((f) => f.document.facet.keyId === keyId);
  if (!entry) return { liveness: undefined, reads: 0, batches: 0 };
  const dead = (reason: string, at?: ReturnType<typeof readsAt>): IssuerKeyReading =>
    ({ liveness: { keyId, live: false, reason }, ...(at ? { block: { number: at.block.number, hash: at.block.hash }, ...at.counts() } : { reads: 0, batches: 0 }) });
  let block: FinalBlock;
  try { block = await deps.head.head(); } catch (e) { return dead('unreadable: ' + (e instanceof Error ? e.message.slice(0, 80) : 'no_verified_head')); }
  const at = readsAt(block, deps.batch);
  try {
    // What the check will ask, said ahead so it travels as one batch. A wrong guess here costs one more read at the
    // same block and changes no answer: the check reads through `at.client` either way.
    const agent = issuer.agent.toLowerCase() as Address;
    const digest = facetDigestOf(await computeFacetHash(entry.document.facet));
    const anchor = facetAnchor({ agent, facetDigest: digest, chainId: issuer.chainId, attestationRegistry: issuer.attestationRegistry });
    const contentId = attestationContentId({ subject: agent, party2: zeroAddress, issuer: agent, schemaId: ISSUER_FACET_SCHEMA_ID as Hex,
      credentialType: ISSUER_FACET_CREDENTIAL_TYPE as Hex, credentialHash: digest as Hex, refUID: zeroHash });
    at.prefetch({
      codes: [agent],
      calls: [
        { address: agent, abi: ERC1271_ABI, functionName: 'isValidSignature', args: [digest, entry.document.signature] },
        { address: issuer.attestationRegistry, abi: attestationRegistryReadAbi, functionName: 'getAttestation', args: [anchor.uid] },
        { address: issuer.attestationRegistry, abi: attestationRegistryReadAbi, functionName: 'isContentRevoked', args: [contentId] },
      ],
    });
    const canonical = at.stillCanonical();
    const [liveness] = await facetLiveness({ ...issuer, facets: [entry] }, {
      client: at.client as never, signatures: classifiedSignatureVerifier(at.client as never, { usv: deps.usv }), nowMs: deps.nowMs });
    if (!liveness) return dead('issuer_key_unresolved', at);
    if (liveness.live && !await canonical) return dead('unreadable: head_not_canonical', at);
    return { liveness, block: { number: block.number, hash: block.hash }, ...at.counts() };
  } catch (e) {
    return dead('unreadable: ' + (e instanceof Error ? e.message.slice(0, 80) : 'read_failed'), at);
  }
}
