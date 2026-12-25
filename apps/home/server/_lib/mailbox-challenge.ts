// Spec 465 §6.3 rule 2: sign-in's code is a mailbox challenge that runs OUTSIDE this server.
//
// A Home with the `MAILBOX_CHALLENGE` service binding relays the address and what the person typed, and never
// holds the expected code. A Home without it runs the code in KV exactly as before. These are two complete
// mechanisms chosen by configuration (ADR-0013): with the binding present, a failure of the challenge service
// fails sign-in. Nothing here falls back to the KV code.
//
// The receipt a correct code yields is kept here, server-side, for its 300 seconds, so an issuance request from
// the same person can present it. It is never sent to the browser and never placed in a cookie.
//
// Never log the address, the code or the receipt.
import {
  parseMailboxReceiptKey, receiptAgent, verifyMailboxReceipt,
  type MailboxChallengeService, type MailboxReceiptKey,
} from '@ap-home/shared/mailbox-receipt';
import type { KVNamespace } from './server-broker';

export type MailboxChallengeBinding = Pick<MailboxChallengeService, 'start' | 'check'>;

export interface MailboxEnv {
  MAILBOX_CHALLENGE?: MailboxChallengeBinding;
  MAILBOX_RECEIPT_JWK?: string;
  MAILBOX_RECEIPT_ESTATE?: string;
  MAILBOX_RECEIPT_ORIGIN?: string;
  MAILBOX_RECEIPT_AUDIENCE?: string;
}

export interface MailboxPins { key: MailboxReceiptKey; estate: string; origin: string; audience: string }

/** The four pins this Home verifies a receipt against, or null when any is missing or malformed. */
export function mailboxPins(env: MailboxEnv): MailboxPins | null {
  const key = parseMailboxReceiptKey(env.MAILBOX_RECEIPT_JWK);
  const estate = env.MAILBOX_RECEIPT_ESTATE?.trim();
  const origin = env.MAILBOX_RECEIPT_ORIGIN?.trim();
  const audience = env.MAILBOX_RECEIPT_AUDIENCE?.trim();
  return key && estate && origin && audience ? { key, estate, origin, audience } : null;
}

/** What the Home keeps between start and verify: which relying audience asked. No code, no address. */
export const pendingChallengeKey = (addressHash: string): string => `mailbox-challenge:${addressHash}`;

const receiptKey = (agent: string): string => `mailbox-receipt:${agent}`;
const seconds = (): number => Math.floor(Date.now() / 1000);

/** Keep a verified receipt for its agent until it ends. Keyed by the agent the receipt itself names. */
export async function keepMailboxReceipt(kv: KVNamespace, receipt: { agent: string; exp: number }, jws: string, now = seconds()): Promise<void> {
  const ttl = receipt.exp - now;
  if (ttl <= 0) return;
  await kv.put(receiptKey(receipt.agent), JSON.stringify({ jws, exp: receipt.exp }), { expirationTtl: ttl });
}

/**
 * The receipt this agent's last correct code left, if it is still good. For the issuance request of a session
 * whose `sub` is `agent`: the caller passes the session's subject, never an agent named in a request body.
 * Verified again here, so a store that outlived the receipt's end returns nothing.
 */
export async function readMailboxReceipt(kv: KVNamespace, env: MailboxEnv, agent: string, now = seconds()): Promise<string | null> {
  const subject = receiptAgent(agent);
  const pins = mailboxPins(env);
  if (!subject || !pins) return null;
  const raw = await kv.get(receiptKey(subject));
  if (!raw) return null;
  let jws: unknown;
  try { jws = (JSON.parse(raw) as { jws?: unknown }).jws; } catch { return null; }
  if (typeof jws !== 'string') return null;
  const verdict = await verifyMailboxReceipt(jws, { ...pins, agent: subject, now });
  return verdict.ok ? jws : null;
}
