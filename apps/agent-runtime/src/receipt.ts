// THE RECEIPT IS ASKED FOR BY ITS HASH (Ring 0 spec 466 L21). viem's `waitForTransactionReceipt` looks once for each
// NEW block number, and skips a block that arrives while it is retrying another read. On a chain that makes a block
// only when there is work, the next one is the 60 s heartbeat: a transaction mined in two seconds was reported after
// 62 (measured 2026-12-26). Here the receipt itself is asked for until it is there, whatever the block number does.
import type { Hex, PublicClient, TransactionReceipt } from 'viem';
import { TransactionReceiptNotFoundError } from 'viem';

export const RECEIPT_EVERY_MS = 250;
export const RECEIPT_TIMEOUT_MS = 60_000;

export async function receiptOf(
  pub: Pick<PublicClient, 'getTransactionReceipt'>,
  hash: Hex,
  o: { everyMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<TransactionReceipt> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = now() + (o.timeoutMs ?? RECEIPT_TIMEOUT_MS);
  for (let failures = 0; ; ) {
    try { return await pub.getTransactionReceipt({ hash }) as TransactionReceipt; }
    catch (e) {
      // Not mined yet is the normal answer. A read that failed is asked again a few times, then reported.
      if (!(e instanceof TransactionReceiptNotFoundError) && ++failures > 3) throw e;
    }
    if (now() >= until) throw new Error(`no receipt for ${hash} in ${Math.round((o.timeoutMs ?? RECEIPT_TIMEOUT_MS) / 1000)} s`);
    await sleep(o.everyMs ?? RECEIPT_EVERY_MS);
  }
}
