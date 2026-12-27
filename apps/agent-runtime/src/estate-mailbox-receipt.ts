// THE MAILBOX RECEIPT VERIFIER, as the estate's credential rows ask for it (Ring 0 spec 465 §6.3 rule 2).
//
// The email row's evidence check (estate-credential-types.ts `emailEvidence`) takes a `VerifyMailboxReceipt` port:
// "is this the estate's receipt for this agent, and what does it attest". The one implementation of the check is
// the pure verifier in @ap-home/shared/mailbox-receipt. This file joins the two: it binds that verifier to ONE
// LAYER'S OWN PINS (the challenge service's public key, and the estate, Home origin and audience a receipt must
// name) and answers in the port's shape.
//
// A layer's pins decide, never its caller's expectation: a caller that asks about another estate, origin or
// audience than the pinned one is refused before the signature is read. It holds no key but the public one, keeps
// no state and signs nothing. Single use is the ledger's job (`MailboxReceiptLedger`), which each layer supplies.
//
// WHO BINDS IT
//   the runtime's route   `POST /session/estate-membership` (index.ts): a receipt is relayed to the estate's issuer
//                         only when this verifier accepts it for the signed-in agent (`relayableMailboxReceipt`).
//   the membership host   scripts/lib/estate-membership-host.mts `authority.mailbox.verifyMailboxReceipt`
//   the approver          evidence/estate-approver-worker.ts (`estateApproverReads(host, { mailbox })`), with the receipt
//                         spent in the approver's own ledger object
//   the evidence authority  evidence/estate-authority-worker.ts `estateEvidence.mailbox`, spent in the authority's own
//                         ledger object (evidence/authority.ts checks it at every judgement)
//   the estate station    evidence/estate-evidence-broker.ts, from the public key in its own policy file, spent in its
//                         own ledger, before it asks the key service for the signature
// The last four are each operator's own wiring: `mailboxEvidencePorts(env, ledger)` below returns exactly the
// `EstateEvidencePorts['mailbox']` value they take, from that layer's own variables and its own ledger.
import {
  parseMailboxReceiptKey, receiptAgent, verifyMailboxReceipt, type MailboxReceiptKey,
} from '@ap-home/shared/mailbox-receipt';
import { isReceiptJws, type EstateEvidencePorts, type MailboxReceiptLedger, type VerifyMailboxReceipt } from './estate-credential-types.js';

/** The four pins, under the names the Home's server already reads them by (apps/home/server/_lib/mailbox-challenge.ts).
 *  Data, not secrets: the key is the challenge service's PUBLIC key. */
export interface MailboxReceiptPinEnv {
  MAILBOX_RECEIPT_JWK?: string;
  MAILBOX_RECEIPT_ESTATE?: string;
  MAILBOX_RECEIPT_ORIGIN?: string;
  MAILBOX_RECEIPT_AUDIENCE?: string;
}
export interface MailboxReceiptPins { key: MailboxReceiptKey; estate: string; origin: string; audience: string }

/** This layer's pins, or null when any one is missing or malformed. No pin has a default. */
export function mailboxReceiptPins(env: MailboxReceiptPinEnv): MailboxReceiptPins | null {
  const key = parseMailboxReceiptKey(env.MAILBOX_RECEIPT_JWK);
  const estate = env.MAILBOX_RECEIPT_ESTATE?.trim();
  const origin = env.MAILBOX_RECEIPT_ORIGIN?.trim();
  const audience = env.MAILBOX_RECEIPT_AUDIENCE?.trim();
  return key && estate && origin && audience ? { key, estate, origin, audience } : null;
}

/**
 * The row's `VerifyMailboxReceipt` port over the shared verifier and this layer's pins. It never throws: a clock that
 * is not Unix seconds, a malformed agent and any verifier failure are each `{ ok: false }`.
 */
export function createMailboxReceiptVerifier(pins: MailboxReceiptPins): VerifyMailboxReceipt {
  return async (jws, expected) => {
    try {
      // The pins decide. A question about anything else is refused, whatever the receipt says.
      if (expected.estate !== pins.estate) return { ok: false, reason: 'estate' };
      if (expected.origin !== pins.origin) return { ok: false, reason: 'origin' };
      if (expected.audience !== pins.audience) return { ok: false, reason: 'audience' };
      // The shared verifier treats a missing agent as "any agent". This port always acts for one.
      if (!receiptAgent(expected.agent)) return { ok: false, reason: 'agent' };
      const verdict = await verifyMailboxReceipt(jws, { ...pins, agent: expected.agent, now: expected.now });
      if (!verdict.ok) return { ok: false, reason: verdict.reason };
      const { addressCommitment, jti, checkedAt } = verdict.receipt;
      return { ok: true, addressCommitment, jti, checkedAt };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  };
}

/**
 * `EstateEvidencePorts['mailbox']` for one checking layer: its pinned origin and audience, the verifier bound to its
 * pinned key, and the single-use ledger it supplies. Undefined when the layer has not pinned all four values, so the
 * email row is refused there (`mailbox_verifier_absent`) and no type is half switched on.
 */
export function mailboxEvidencePorts(env: MailboxReceiptPinEnv, receipts?: MailboxReceiptLedger): NonNullable<EstateEvidencePorts['mailbox']> | undefined {
  const pins = mailboxReceiptPins(env);
  if (!pins) return undefined;
  return { origin: pins.origin, audience: pins.audience, verifyMailboxReceipt: createMailboxReceiptVerifier(pins), ...(receipts ? { receipts } : {}) };
}

/**
 * THE RUNTIME'S OWN CHECK before a receipt leaves it for the estate's issuer. The runtime is the workload, so this is
 * not an approval: the issuer vault, the approver and the evidence authority each verify the receipt again with
 * their own pins and spend it in their own ledgers. It keeps a receipt for another agent, another estate or under
 * another key from opening anything, and it means an estate whose runtime has no pins asks for no Email Verified.
 *
 * Returns the receipt to relay, or undefined.
 *   accepted                    relayed: it can open an issuance.
 *   refused only for its age    relayed: an expired receipt opens nothing at any layer, but the issuer's harness uses
 *                               the same call to hand over a credential that was signed inside the window and has
 *                               been waiting for the estate's status publication (the `pending` answer).
 *   anything else               not relayed.
 */
export async function relayableMailboxReceipt(
  mailbox: EstateEvidencePorts['mailbox'], receipt: string | undefined,
  expected: { estate: string; origin: string; agent: string; now: number },
): Promise<string | undefined> {
  if (!mailbox?.verifyMailboxReceipt || !isReceiptJws(receipt) || mailbox.origin !== expected.origin) return undefined;
  const seen = await mailbox.verifyMailboxReceipt(receipt, { ...expected, audience: mailbox.audience }).catch(() => null);
  if (!seen) return undefined;
  return seen.ok === true || seen.reason === 'expired' ? receipt : undefined;
}
