// A SIGNATURE APPROVED A MOMENT AGO — the approved-hash sentinel (0x03) is true on chain only once the person's
// approve-hash userOp has landed, and the read that checks it may reach a node that has not seen that block yet (found
// live, 2026-10-26: `/harness/authorize` submit answered, the next `/harness/ask` read "delegation signature did not
// verify", about one act in three — a remove, an accept, an add). A sentinel that does not verify is read again for a
// few seconds before it is refused; any other signature is answered by its first read (a key signature does not
// become valid later, so waiting would only delay a refusal).
import type { Hex } from 'viem';
import { UserOpFeeCapError } from './userop-fee-cap.js';

export const APPROVED_HASH_SENTINEL = '0x03';
export const SETTLE_TRIES = 5;
export const SETTLE_EVERY_MS = 1500;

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
}): Promise<{ receipt: R | null; inner: Judged; ran: 'here' | 'elsewhere' | 'superseded' | 'not-run'; attempts: number; error?: string }> {
  const tries = input.tries ?? 3;
  /** Sends whose outcome we never saw (no receipt): the only place our op could have run unseen. */
  let unseen = 0;
  // A send that THROWS (the shared relayer's nonce taken under it: "nonce too low", a replaced transaction) is the
  // same unknown as a receipt without our op — the nonce decides — never a bare 500 to the person.
  let error: string | undefined;
  const send = async (): Promise<{ receipt: R | null; inner: Judged }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = input.sendTimeoutMs ?? SEND_TIMEOUT_MS;
    const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no receipt in ${Math.round(limit / 1000)} s`)), limit); });
    try { const r = await Promise.race([input.submit(), timedOut]); return { receipt: r, inner: input.judge(r) }; }
    catch (e) {
      // Over the fee ceiling (userop-fee-cap.ts): refused before anything was sent, and the same op would be refused
      // again, so it is a final answer for the caller, never an unknown to resend.
      if (e instanceof UserOpFeeCapError) throw e;
      error = e instanceof Error ? e.message : String(e); unseen++; return { receipt: null, inner: { ok: false, matched: false } };
    }
    finally { clearTimeout(timer); }
  };
  let { receipt, inner } = await send();
  for (let attempt = 1; ; attempt++) {
    if (inner.ok || inner.matched !== false) return { receipt, inner, ran: 'here', attempts: attempt };
    const now = await input.nonceNow().catch(() => null);
    if (now !== null && now > input.opNonce) return { receipt, inner, ran: unseen > 0 ? 'elsewhere' : 'superseded', attempts: attempt, ...(error ? { error } : {}) };
    if (attempt >= tries) return { receipt, inner, ran: 'not-run', attempts: attempt, ...(error ? { error } : {}) };
    ({ receipt, inner } = await send());
  }
}
