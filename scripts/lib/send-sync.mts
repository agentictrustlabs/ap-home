/**
 * THE RECEIPT COMES BACK WITH THE SEND.
 *
 * A script sent a transaction, then asked the chain for its receipt until it was there: a request each time, from far
 * away. A town's gateway answers `eth_sendRawTransactionSync` (EIP-7966) with the receipt itself, having watched for
 * it from beside the chain. `sendSync(fetch)` gives a fetch that uses it without the caller knowing: a send goes out
 * as the waiting kind, its receipt is kept, the caller gets the transaction hash it expects, and when it asks for
 * that receipt it is answered from what was kept, with no request.
 *
 * A gateway that does not have the method says so (-32601) before anything is sent: the plain send goes out instead
 * and that gateway is not asked again. A wait that ran out (code 4) still names the hash: the transaction is in, and
 * the caller polls for it as it always did. Any other answer is the chain's own and is handed back unchanged.
 * CHAIN_SEND_SYNC=0 turns it off.
 */
type Rpc = { jsonrpc?: string; id?: unknown; method?: string; params?: unknown[] };
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

export function sendSync(inner: typeof fetch): typeof fetch {
  const without = new Set<string>(), kept = new Map<string, unknown>();
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const text = typeof init?.body === 'string' ? init.body : null;
    if (!text || (init?.method ?? 'GET').toUpperCase() !== 'POST' || !text.includes('"eth_')) return inner(input, init);
    let call: Rpc;
    try { call = JSON.parse(text) as Rpc; } catch { return inner(input, init); }
    if (Array.isArray(call) || typeof call?.method !== 'string') return inner(input, init);
    const where = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (call.method === 'eth_getTransactionReceipt') {
      const receipt = kept.get(`${where}|${String(call.params?.[0]).toLowerCase()}`);
      return receipt ? json({ jsonrpc: '2.0', id: call.id ?? null, result: receipt }) : inner(input, init);
    }
    if (call.method !== 'eth_sendRawTransaction' || without.has(where)) return inner(input, init);
    const res = await inner(input, { ...init, body: JSON.stringify({ ...call, method: 'eth_sendRawTransactionSync' }) });
    const answer = await res.clone().json().catch(() => null) as { result?: { transactionHash?: string }; error?: { code?: number; data?: unknown } } | null;
    if (answer?.error?.code === -32601) { without.add(where); return inner(input, init); }
    const hash = answer?.result?.transactionHash;
    if (typeof hash === 'string') {
      kept.set(`${where}|${hash.toLowerCase()}`, answer!.result);
      return json({ jsonrpc: '2.0', id: call.id ?? null, result: hash });
    }
    if (answer?.error?.code === 4 && typeof answer.error.data === 'string') return json({ jsonrpc: '2.0', id: call.id ?? null, result: answer.error.data });
    return res;
  }) as typeof fetch;
}

/** Installed once for the process, by the scripts that send to a town's chain. */
export function installSendSync(): void {
  const g = globalThis as { fetch: typeof fetch; __sendSync?: boolean };
  if (g.__sendSync || process.env.CHAIN_SEND_SYNC === '0') return;
  g.__sendSync = true;
  g.fetch = sendSync(g.fetch);
}
