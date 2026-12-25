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

export type MailboxChallengeBinding = Pick<MailboxChallengeService, 'start' | 'check' | 'bind'>;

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
  // A receipt bound late from an earlier code never replaces a fresher one.
  const held = await kv.get(receiptKey(receipt.agent));
  if (held) {
    try { if (((JSON.parse(held) as { exp?: number }).exp ?? 0) >= receipt.exp) return; } catch { /* replace it */ }
  }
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

// ── A first-time person: the code was right before any agent existed ────────────────────────────────────────────
//
// `check` with no agent returns a single-use confirmation handle. The handle stays in this server's store with the
// address `bind` needs, for what is left of the 300 seconds, under the hash of a random id. The browser holds only
// that id, in an HttpOnly cookie: it is not a bearer, it says nothing, and no script can read it. The next time this
// browser proves a credential (recognition.ts `withRecognition`), the agent exists and the confirmation is bound.
//
// The address is in the store for at most 300 seconds because `bind` must name it and only the challenge service can
// turn an address into its commitment.

const CONFIRMATION_SECURE = '__Secure-ap_mailbox';
const CONFIRMATION_PLAIN = 'ap_mailbox';
const confirmationKey = (idHash: string): string => `mailbox-confirmation:${idHash}`;
export interface CookieScope { secure: boolean; attrs: string }

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function withCookie(res: Response, cookie: string): Response {
  const out = new Response(res.body, res);
  out.headers.append('set-cookie', cookie);
  return out;
}

// Lax, because the agent may come to exist on a provider's callback, which arrives as a top-level navigation.
const cookieOf = (scope: CookieScope, value: string): string =>
  `${scope.secure ? CONFIRMATION_SECURE : CONFIRMATION_PLAIN}=${value}; ${scope.attrs.replace('SameSite=Strict', 'SameSite=Lax')}`;

function readConfirmationId(request: Request): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === CONFIRMATION_SECURE || k === CONFIRMATION_PLAIN) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

/** Keep the handle server-side and give the browser the opaque id. `scope` is built for the seconds that remain. */
export async function keepMailboxConfirmation(
  res: Response, kv: KVNamespace, confirmed: { address: string; confirmation: string; checkedAt: number },
  scope: (maxAge: number) => CookieScope, now = seconds(),
): Promise<Response> {
  const ttl = confirmed.checkedAt + 300 - now;
  if (ttl <= 0) return res;
  const b = crypto.getRandomValues(new Uint8Array(32));
  const id = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await kv.put(confirmationKey(await sha256Hex(id)), JSON.stringify(confirmed), { expirationTtl: ttl });
  return withCookie(res, cookieOf(scope(ttl), id));
}

/**
 * The agent exists now: bind this browser's confirmation to it and keep the receipt as the sign-in path does.
 * Never throws and never changes the outcome of the sign-in it rides on. Single use here as well as at the service.
 */
export async function bindMailboxConfirmation(
  res: Response, ctx: { request: Request; env: { AUTH_CODES: KVNamespace } & MailboxEnv }, agent: string, expired: CookieScope,
): Promise<Response> {
  try {
    const id = readConfirmationId(ctx.request);
    if (!id) return res;
    const { env } = ctx;
    const cleared = withCookie(res, cookieOf(expired, ''));
    const key = confirmationKey(await sha256Hex(id));
    const raw = await env.AUTH_CODES.get(key);
    if (!raw) return cleared;
    await env.AUTH_CODES.delete(key);
    const pins = mailboxPins(env);
    const subject = receiptAgent(agent);
    if (!env.MAILBOX_CHALLENGE || !pins || !subject) return cleared;
    const kept = JSON.parse(raw) as { address?: unknown; confirmation?: unknown };
    if (typeof kept.address !== 'string' || typeof kept.confirmation !== 'string') return cleared;
    const bound = await env.MAILBOX_CHALLENGE.bind({ address: kept.address, confirmation: kept.confirmation, agent: subject, audience: pins.audience });
    if (!bound.ok) {
      console.warn(`[signin] mailbox confirmation not bound: ${bound.reason}`);
      return cleared;
    }
    const verdict = await verifyMailboxReceipt(bound.receipt, { ...pins, agent: subject, now: seconds() });
    if (!verdict.ok) {
      console.warn(`[signin] bound mailbox receipt refused: ${verdict.reason}`);
      return cleared;
    }
    await keepMailboxReceipt(env.AUTH_CODES, verdict.receipt, bound.receipt);
    return cleared;
  } catch {
    console.warn('[signin] mailbox confirmation not bound: the challenge service or the store did not answer');
    return res;
  }
}
