// A SIGNATURE APPROVED A MOMENT AGO — the approved-hash sentinel (0x03) is true on chain only once the person's
// approve-hash userOp has landed, and the read that checks it may reach a node that has not seen that block yet (found
// live, 2026-10-26: `/harness/authorize` submit answered, the next `/harness/ask` read "delegation signature did not
// verify", about one act in three — a remove, an accept, an add). A sentinel that does not verify is read again for a
// few seconds before it is refused; any other signature is answered by its first read (a key signature does not
// become valid later, so waiting would only delay a refusal).
import type { Hex } from 'viem';
import { UserOpFeeCapError } from './userop-fee-cap.js';
import { UserOperationFailedError } from '@agenticprimitives/agent-account';

export const APPROVED_HASH_SENTINEL = '0x03';
// The same six seconds in all as before, asked every 300 ms: the node has the block a moment after it is made, so a
// 1.5 s pause was mostly time the person waited for nothing (spec 466 L17).
export const SETTLE_TRIES = 21;
export const SETTLE_EVERY_MS = 300;

export async function verifyAllowingSettle(
  read: () => Promise<boolean>,
  signature: Hex | string,
  opts: { tries?: number; everyMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  if (await read().catch(() => false)) return true;
  if (String(signature).toLowerCase() !== APPROVED_HASH_SENTINEL) return false;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 1; i < (opts.tries ?? SETTLE_TRIES); i++) {
    await sleep(opts.everyMs ?? SETTLE_EVERY_MS);
    if (await read().catch(() => false)) return true;
  }
  return false;
}

/**
 * A USEROP THAT IS NOT IN ITS RECEIPT MAY NOT HAVE RUN AT ALL (found live, 2026-10-26). The relayer key is shared, so a
 * handleOps send can be replaced by another path's transaction with the same nonce; the receipt handed back then holds
 * no UserOperationEvent of ours — and the approval it carried never ran (the next ask read "delegation signature did
 * not verify", and kept reading it: waiting does not land an op that was dropped). The account's own nonce says which:
 * unmoved ⇒ it did not run, and the same signed op (still valid — its nonce is the account's) is sent again.
 *
 * MOVED IS NOT "IT RAN" (found live, 2026-12-02, tx 0x69b3c260…). The harness's service SA is ONE account shared by every
 * run on the estate, and every op it builds reads the same nonce key — three concurrent runs built three DIFFERENT ops at
 * nonce 2471; one landed (0x3b9f2c25…), the other two bundles reverted `FailedOp(0, "AA25 invalid account nonce")` (status
 * 0, no logs). The nonce had moved, so this read "it ran elsewhere", and `treasury.fund` reported `done` with the failed
 * transaction's hash. A moved nonce says SOME op of the account ran, never that ours did. Ours can only have run in a
 * send whose receipt we never saw (it threw, or timed out); when every send came back with a receipt and none carries our
 * op, our op ran nowhere — `superseded`: the nonce was spent by another op, nothing of ours changed, and the same signed op
 * can never be sent again (its nonce is gone). `elsewhere` is kept ONLY for the receipt-less case, and it is a possibility,
 * not a proof — a caller that moves value says the outcome is uncertain rather than done.
 */
/** Three sends of this fit inside the Home proxy's 120 s with room for the reads around them. */
/**
 * THE RECEIPT IS READ HERE, NOT BELIEVED FROM THE CLIENT (spec 448; audit T1-authority-keys-6 at the pin bump). The account
 * client now REJECTS a mined operation whose inner call reverted, or a receipt that carries another operation, with
 * `UserOperationFailedError` — before this module's judge could read it. Treated as a send error, that became "no
 * receipt" and the nonce decided ("effect uncertain") for an op that in fact ran here and reverted. So the error's own
 * transaction is fetched and handed to the SAME judge (our userOpHash in that receipt): a revert of ours is a failed step,
 * another op's receipt is not ours. Any other error is the caller's, unchanged.
 */
export async function receiptOfRejectedOp<R>(e: unknown, fetchReceipt: (hash: Hex) => Promise<R>): Promise<R> {
  if (e instanceof UserOperationFailedError && /^0x[0-9a-fA-F]{64}$/.test(String(e.transactionHash ?? ''))) return fetchReceipt(e.transactionHash);
  throw e;
}

export const SEND_TIMEOUT_MS = 25_000;
export interface Judged { ok: boolean; matched?: boolean }
export async function submitUntilRun<R>(input: {
  submit: () => Promise<R>;
  judge: (receipt: R) => Judged;
  /** The account's nonce for the op's key, read now. */
  nonceNow: () => Promise<bigint>;
  opNonce: bigint;
  tries?: number;
  /** How long one send may wait for its receipt. A replaced transaction is never mined, and the receipt wait would sit
   *  out its own default (3 minutes, seen live) — past the Home proxy's 2 minutes, a 502 to the person. */
  sendTimeoutMs?: number;
  /** Before answering `elsewhere`, how long the sends that timed out are still waited on for their receipt (judged like
   *  any other). A slow block is the commonest "no receipt in 25 s", and its op ran HERE — answering "uncertain" for it
   *  turned a landed fund into a failed one, which a re-plan mints again (review B-2). */
  lateReceiptMs?: number;
}): Promise<{ receipt: R | null; inner: Judged; ran: 'here' | 'elsewhere' | 'superseded' | 'not-run'; attempts: number; error?: string }> {
  const tries = input.tries ?? 3;
  /** Sends whose outcome we never saw (no receipt): the only place our op could have run unseen. */
  let unseen = 0;
  // A send that THROWS (the shared relayer's nonce taken under it: "nonce too low", a replaced transaction) is the
  // same unknown as a receipt without our op — the nonce decides — never a bare 500 to the person.
  let error: string | undefined;
  /** Submissions that timed out, still running: their receipts may yet arrive. */
  const pending: Promise<R>[] = [];
  const send = async (): Promise<{ receipt: R | null; inner: Judged }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = input.sendTimeoutMs ?? SEND_TIMEOUT_MS;
    const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no receipt in ${Math.round(limit / 1000)} s`)), limit); });
    const submitted = input.submit();
    try { const r = await Promise.race([submitted, timedOut]); return { receipt: r, inner: input.judge(r) }; }
    catch (e) {
      // Over the fee ceiling (userop-fee-cap.ts): refused before anything was sent, and the same op would be refused
      // again, so it is a final answer for the caller, never an unknown to resend.
      if (e instanceof UserOpFeeCapError) throw e;
      error = e instanceof Error ? e.message : String(e); unseen++;
      if (/^no receipt in /.test(error)) pending.push(submitted);
      submitted.catch(() => undefined);
      return { receipt: null, inner: { ok: false, matched: false } };
    }
    finally { clearTimeout(timer); }
  };
  let { receipt, inner } = await send();
  for (let attempt = 1; ; attempt++) {
    if (inner.ok || inner.matched !== false) return { receipt, inner, ran: 'here', attempts: attempt };
    const now = await input.nonceNow().catch(() => null);
    if (now !== null && now > input.opNonce) {
      if (unseen === 0) return { receipt, inner, ran: 'superseded', attempts: attempt, ...(error ? { error } : {}) };
      // A send we never saw answer may have run OUR op — its receipt is the only evidence, so wait for it (bounded).
      const late = await lateReceipt(pending, input.judge, input.lateReceiptMs ?? LATE_RECEIPT_MS);
      if (late) return { receipt: late.receipt, inner: late.inner, ran: 'here', attempts: attempt };
      return { receipt, inner, ran: 'elsewhere', attempts: attempt, ...(error ? { error } : {}) };
    }
    if (attempt >= tries) return { receipt, inner, ran: 'not-run', attempts: attempt, ...(error ? { error } : {}) };
    ({ receipt, inner } = await send());
  }
}

/** Bounded wait for a timed-out send's receipt. */
export const LATE_RECEIPT_MS = 20_000;
async function lateReceipt<R>(pending: Promise<R>[], judge: (r: R) => Judged, ms: number): Promise<{ receipt: R; inner: Judged } | null> {
  if (!pending.length) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); });
  const judged = pending.map((p) => p.then((receipt) => { const inner = judge(receipt); return inner.ok || inner.matched !== false ? { receipt, inner } : null; }, () => null));
  // The first send whose receipt names our op answers; one that does not is no answer, and the wait goes on.
  const firstOurs = new Promise<{ receipt: R; inner: Judged } | null>((resolve) => {
    let left = judged.length;
    for (const j of judged) void j.then((v) => { if (v) resolve(v); else if (--left === 0) resolve(null); });
  });
  try { return await Promise.race([firstOurs, deadline]); } finally { clearTimeout(timer); }
}
