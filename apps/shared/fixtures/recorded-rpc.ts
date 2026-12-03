// TEST SUPPORT — replay a recorded JSON-RPC capture through the REAL viem transport (`fetch` is the only stand-in).
//
// A request is answered only when the capture holds the exact request the reader made (method + params at the recorded
// block); anything else is an `unrecorded` JSON-RPC error AND is listed in `misses`, so a test can assert the reader made
// exactly the reads it claims. Faults are injected at the transport, the way a real outage arrives: an HTTP 503, a
// rate-limit JSON-RPC error, a malformed body, or a hang (the reader's own timeout ends it).
import captured from './faithnet-epochless-accounts.json';
import { decodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from 'viem';

export interface RecordedCapture {
  estate: string; rpc: string; chainId: number; block: string; blockHash: Hex;
  contracts: { UNIVERSAL_SIGNATURE_VALIDATOR: string; DELEGATION_MANAGER: string };
  digest: Hex; delegationHash: Hex;
  accounts: Array<{
    label: string; address: string; affected: boolean; persona?: string; erc1967Implementation: string;
    custodyEpochResponse: { result?: unknown; error?: unknown };
    signatures: Record<string, Hex>; isValidSigAnswers: Record<string, unknown>;
    /** A real delegation from the account, signed by its custodian over faithnet's EIP-712 digest (never submitted). */
    delegation?: { delegator: Hex; delegate: Hex; authority: Hex; caveats: Array<{ enforcer: Hex; terms: Hex; args: Hex }>; salt: string; signature: Hex; hash: Hex };
  }>;
  responses: Record<string, { result?: unknown; error?: unknown }>;
}

export const FAITHNET_EPOCHLESS = captured as unknown as RecordedCapture;

export type Fault = 'http-503' | 'rate-limited' | 'malformed' | 'hang' | 'epoch-call-503' | 'epoch-call-rate-limited';

export interface ReplayControl {
  /** Requests the capture did not hold. */
  misses: string[];
  /** Every request made, `method|to|selector`. */
  calls: string[];
  /** A transport fault for every request (or only the `custodyEpoch()` call, for the `epoch-call-*` faults). */
  fault: Fault | null;
  /** Delegation hashes revoked on chain — overrides the recorded `isRevoked` answer (false at capture) for them. */
  revoked: Set<string>;
}

const REVOKE_ABI = parseAbi(['function isRevoked(bytes32 delegationHash) view returns (bool)']);
const EPOCH_SELECTOR = '0xb1aa3761';

const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)]))
  : typeof v === 'string' ? v.toLowerCase() : v;
const keyOf = (method: string, params: unknown[]) => `${method}|${JSON.stringify(canon(params))}`;

/** A `fetch` that answers `capture.rpc` from the capture. Install with `vi.stubGlobal('fetch', r.fetch)`. */
export function replay(capture: RecordedCapture = FAITHNET_EPOCHLESS): { fetch: typeof fetch; control: ReplayControl } {
  const table = new Map<string, { result?: unknown; error?: unknown }>();
  for (const [k, v] of Object.entries(capture.responses)) {
    const i = k.indexOf('|');
    table.set(keyOf(k.slice(0, i), JSON.parse(k.slice(i + 1))), v);
  }
  const control: ReplayControl = { misses: [], calls: [], fault: null, revoked: new Set() };
  const dm = capture.contracts.DELEGATION_MANAGER.toLowerCase();
  const answer = (q: { id: number; method: string; params: unknown[] }) => {
    const tx = (q.method === 'eth_call' ? q.params[0] : null) as { to?: string; data?: Hex; input?: Hex } | null;
    const data = (tx?.data ?? tx?.input) as Hex | undefined;
    control.calls.push(`${q.method}|${tx?.to?.toLowerCase() ?? String(q.params[0] ?? '')}|${data?.slice(0, 10) ?? ''}`);
    if (control.fault === 'rate-limited' || (control.fault === 'epoch-call-rate-limited' && data?.startsWith(EPOCH_SELECTOR)))
      return { jsonrpc: '2.0', id: q.id, error: { code: -32005, message: 'rate limit exceeded' } };
    if (q.method === 'eth_chainId') return { jsonrpc: '2.0', id: q.id, result: `0x${capture.chainId.toString(16)}` };
    if (tx && tx.to?.toLowerCase() === dm && data) {
      const d = decodeFunctionData({ abi: REVOKE_ABI, data });
      if (control.revoked.has(String(d.args[0]).toLowerCase()))
        return { jsonrpc: '2.0', id: q.id, result: encodeFunctionResult({ abi: REVOKE_ABI, functionName: 'isRevoked', result: true }) };
    }
    // viem sends `{ data, to }` for eth_call; the capture recorded the same two fields.
    const params = tx ? [{ data, to: tx.to }, ...q.params.slice(1)] : q.params;
    const hit = table.get(keyOf(q.method, params));
    if (!hit) { control.misses.push(keyOf(q.method, params)); return { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'unrecorded request' } }; }
    return hit.error !== undefined ? { jsonrpc: '2.0', id: q.id, error: hit.error } : { jsonrpc: '2.0', id: q.id, result: hit.result };
  };
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(capture.rpc)) throw new Error(`no network for ${url}`);
    const body = JSON.parse(String(init?.body ?? 'null'));
    const first = Array.isArray(body) ? body[0] : body;
    const isEpoch = first?.method === 'eth_call' && String(first?.params?.[0]?.data ?? '').startsWith(EPOCH_SELECTOR);
    if (control.fault === 'http-503' || (control.fault === 'epoch-call-503' && isEpoch)) return new Response('upstream unavailable', { status: 503 });
    if (control.fault === 'malformed') return new Response('<html>gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    if (control.fault === 'hang') return new Promise<Response>(() => { /* never answers: the reader's timeout ends it */ });
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: f, control };
}

/** The recorded account by label prefix. */
export const account = (label: string, capture: RecordedCapture = FAITHNET_EPOCHLESS) => {
  const a = capture.accounts.find((x) => x.label.startsWith(label));
  if (!a) throw new Error(`no recorded account ${label}`);
  return a;
};
