// Spec 465 §6.3 rule 2. The mailbox challenge runs outside the Home's server. What it leaves behind is this
// receipt: a compact JWS (ES256) saying "the holder of this mailbox typed the code we sent, for this agent, at
// this time". The Home's sign-in, the approver, the authority and the membership host all read it with the
// verifier below, against a public key each of them pins. Nothing here is stateful and nothing here holds a secret.
//
// The receipt is EVIDENCE for one rule (`mailbox-challenge-v1`). It authorizes nothing by itself: an issuer still
// needs its mandate, and a consumer that issues from it must also spend its `jti` once per purpose (the ledger).
//
// Times are unix SECONDS throughout.

export const MAILBOX_RECEIPT_TYPE = 'MailboxChallengeReceiptV1' as const;
export const MAILBOX_RECEIPT_TYP = 'ap-mailbox-receipt+jwt' as const;
export const MAILBOX_RULE_ID = 'mailbox-challenge-v1' as const;
/** Seconds a receipt is good for after the code was checked (spec 465 §6.3 rule 3). */
export const MAILBOX_RECEIPT_TTL = 300;

export interface MailboxChallengeReceiptV1 {
  type: typeof MAILBOX_RECEIPT_TYPE;
  /** The estate whose challenge service ran the check, e.g. `ap1`. */
  estate: string;
  /** The Home origin the person signed in at. */
  origin: string;
  /** Who the receipt is for: the estate's issuance side, as one pinned identifier. */
  audience: string;
  /** HMAC-SHA-256 of the normalised address under a secret only the challenge service holds (base64url, 43 chars). */
  addressCommitment: string;
  /** The person's Smart Agent as lowercase CAIP-10. */
  agent: string;
  ruleId: typeof MAILBOX_RULE_ID;
  checkedAt: number;
  /** Always `checkedAt + 300`. */
  exp: number;
  /** 128 random bits, base64url. One per successful check. */
  jti: string;
}

export interface MailboxReceiptKey { kty: 'EC'; crv: 'P-256'; x: string; y: string }

export type MailboxReceiptRefusal =
  | 'malformed' | 'header' | 'key' | 'signature' | 'fields'
  | 'estate' | 'origin' | 'audience' | 'agent' | 'not_yet_valid' | 'expired';

export type MailboxReceiptVerdict =
  | { ok: true; receipt: MailboxChallengeReceiptV1 }
  | { ok: false; reason: MailboxReceiptRefusal };

export interface MailboxReceiptExpectation {
  /** The pinned public key. Never read from the token: a `kid`, `jwk` or `jku` header refuses the receipt. */
  key: MailboxReceiptKey;
  estate: string;
  origin: string;
  audience: string;
  /** Required by every consumer that acts for one agent. Compared case-insensitively. */
  agent?: string;
  /** Unix seconds. */
  now: number;
  /** How far ahead of `now` a `checkedAt` may be (clocks on two hosts). Default 5, at most 60. */
  skewSeconds?: number;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const CAIP10 = /^eip155:[1-9]\d*:0x[0-9a-f]{40}$/;
const PAYLOAD_KEYS = 'addressCommitment agent audience checkedAt estate exp jti origin ruleId type';

export function b64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text: string): Uint8Array {
  if (!B64URL.test(text)) throw Error('not base64url');
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  if (b64urlEncode(out) !== text) throw Error('not canonical base64url');
  return out;
}

/** The agent as a receipt names it, or null when the value is not a CAIP-10 account. */
export function receiptAgent(agent: string): string | null {
  const a = typeof agent === 'string' ? agent.trim().toLowerCase() : '';
  return CAIP10.test(a) && !/:0x0{40}$/.test(a) ? a : null;
}

export function isMailboxReceiptKey(k: unknown): k is MailboxReceiptKey {
  if (!k || typeof k !== 'object') return false;
  const j = k as Record<string, unknown>;
  return j.kty === 'EC' && j.crv === 'P-256' && !('d' in j) &&
    [j.x, j.y].every((v) => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v));
}

/** Parse a pinned public key from a variable. Refuses a private key and anything that is not P-256. */
export function parseMailboxReceiptKey(text: string | undefined): MailboxReceiptKey | null {
  try {
    const j = JSON.parse(text ?? '') as Record<string, unknown>;
    return isMailboxReceiptKey(j) ? { kty: 'EC', crv: 'P-256', x: j.x as string, y: j.y as string } : null;
  } catch {
    return null;
  }
}

export function isMailboxReceiptPayload(p: unknown): p is MailboxChallengeReceiptV1 {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  const r = p as Record<string, unknown>;
  const text = (v: unknown, max = 256) => typeof v === 'string' && v.length > 0 && v.length <= max;
  return Object.keys(r).sort().join(' ') === PAYLOAD_KEYS &&
    r.type === MAILBOX_RECEIPT_TYPE && r.ruleId === MAILBOX_RULE_ID &&
    text(r.estate, 64) && text(r.origin) && text(r.audience) &&
    typeof r.addressCommitment === 'string' && /^[A-Za-z0-9_-]{43}$/.test(r.addressCommitment) &&
    typeof r.agent === 'string' && receiptAgent(r.agent) === r.agent &&
    Number.isSafeInteger(r.checkedAt) && (r.checkedAt as number) > 0 &&
    r.exp === (r.checkedAt as number) + MAILBOX_RECEIPT_TTL &&
    typeof r.jti === 'string' && /^[A-Za-z0-9_-]{22}$/.test(r.jti);
}

/** The ASCII signing input for a receipt. The header is fixed: no `kid`, so no verifier is tempted to look one up. */
export function mailboxReceiptSigningInput(receipt: MailboxChallengeReceiptV1): string {
  const enc = (v: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(v)));
  return `${enc({ alg: 'ES256', typ: MAILBOX_RECEIPT_TYP })}.${enc(receipt)}`;
}

/**
 * Verify a mailbox challenge receipt. Pure: no network, no storage, no key lookup.
 * Every field is checked against what the caller expects; an unexpected header or payload member refuses it.
 */
export async function verifyMailboxReceipt(jws: string, expect: MailboxReceiptExpectation): Promise<MailboxReceiptVerdict> {
  const no = (reason: MailboxReceiptRefusal): MailboxReceiptVerdict => ({ ok: false, reason });
  if (!Number.isSafeInteger(expect.now) || expect.now <= 0 || expect.now > 100_000_000_000) throw TypeError('now must be unix seconds');
  const skew = expect.skewSeconds ?? 5;
  if (!Number.isSafeInteger(skew) || skew < 0 || skew > 60) throw TypeError('skewSeconds must be 0..60');
  if (typeof jws !== 'string' || jws.length > 2048) return no('malformed');
  const parts = jws.split('.');
  if (parts.length !== 3) return no('malformed');
  let header: unknown; let payload: unknown; let signature: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(parts[0]!)));
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(parts[1]!)));
    signature = b64urlDecode(parts[2]!);
  } catch {
    return no('malformed');
  }
  const h = header as Record<string, unknown> | null;
  if (!h || typeof h !== 'object' || Object.keys(h).sort().join(' ') !== 'alg typ' || h.alg !== 'ES256' || h.typ !== MAILBOX_RECEIPT_TYP) return no('header');
  if (signature.length !== 64) return no('signature');
  if (!isMailboxReceiptKey(expect.key)) return no('key');
  let key: CryptoKey;
  try {
    const { kty, crv, x, y } = expect.key;
    key = await crypto.subtle.importKey('jwk', { kty, crv, x, y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch {
    return no('key');
  }
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature as BufferSource, signed as BufferSource))) return no('signature');
  if (!isMailboxReceiptPayload(payload)) return no('fields');
  // The bytes that were signed must be the canonical form of what was read: no duplicate keys, no second spelling.
  if (mailboxReceiptSigningInput(payload) !== `${parts[0]}.${parts[1]}`) return no('fields');
  if (payload.estate !== expect.estate) return no('estate');
  if (payload.origin !== expect.origin) return no('origin');
  if (payload.audience !== expect.audience) return no('audience');
  if (expect.agent !== undefined && receiptAgent(expect.agent) !== payload.agent) return no('agent');
  if (payload.checkedAt > expect.now + skew) return no('not_yet_valid');
  if (expect.now >= payload.exp) return no('expired');
  return { ok: true, receipt: payload };
}

/**
 * A consumer that ISSUES from a receipt spends it once per purpose. One sign-in code yields two credentials
 * (spec 465 §6.3), so the scope is part of the key: the member credential and the email credential each spend
 * the same `jti` under their own scope, and neither can spend it twice.
 */
export interface MailboxReceiptLedger {
  /** True exactly once for a `(scope, jti)` pair. `exp` (unix seconds) lets the ledger forget it afterwards. */
  consume(entry: { scope: string; jti: string; exp: number }): Promise<boolean>;
}

/** The test double. A process restart forgets everything, so never use it where a credential is issued. */
export function memoryMailboxReceiptLedger(now: () => number): MailboxReceiptLedger {
  const spent = new Map<string, number>();
  return {
    async consume({ scope, jti, exp }) {
      const at = now();
      for (const [k, e] of spent) if (e <= at) spent.delete(k);
      if (!scope || !jti || exp <= at) return false;
      const key = `${scope}\n${jti}`;
      if (spent.has(key)) return false;
      spent.set(key, exp);
      return true;
    },
  };
}

// ── The challenge service, as its callers see it (the runtime's private Worker implements it) ───────────────────

export type MailboxStartRefusal = 'invalid_address' | 'audience_mismatch' | 'mail_unavailable';
export type MailboxCheckRefusal =
  | 'invalid_address' | 'invalid_code' | 'invalid_agent' | 'audience_mismatch'
  | 'no_challenge' | 'expired' | 'too_many_tries' | 'wrong_code' | 'signer_unavailable';

export type MailboxStartResult = { ok: true; expiresAt: number } | { ok: false; reason: MailboxStartRefusal };
/**
 * A correct code for an agent returns the receipt. A correct code with NO agent (a first-time person whose agent does
 * not exist yet) signs nothing: it returns a single-use `confirmation` handle and the time the code was checked, and
 * `bind` turns that into the receipt once the agent exists, inside the same 300 seconds.
 */
export type MailboxCheckResult =
  | { ok: true; receipt: string }
  | { ok: true; receipt: null; confirmation: string; checkedAt: number }
  | { ok: false; reason: MailboxCheckRefusal };

export type MailboxBindRefusal =
  | 'invalid_address' | 'invalid_agent' | 'audience_mismatch'
  | 'no_confirmation' | 'wrong_confirmation' | 'expired' | 'signer_unavailable';
export type MailboxBindResult = { ok: true; receipt: string } | { ok: false; reason: MailboxBindRefusal };

export type MailboxReceiptUse =
  | { ok: true; receipt: MailboxChallengeReceiptV1 }
  | { ok: false; reason: MailboxReceiptRefusal | 'address' | 'spent' | 'unavailable' };

/** The RPC surface of the private challenge Worker. A service binding to it has this type. */
export interface MailboxChallengeService {
  /** Make a code for the address, mail it, and keep only its keyed digest for 300 seconds. Starting again replaces it. */
  start(input: { address: string; audience: string }): Promise<MailboxStartResult>;
  /** Compare what the person typed (5 tries, single use). A correct code for an agent returns the signed receipt. */
  check(input: { address: string; code: string; agent: string | null; audience: string }): Promise<MailboxCheckResult>;
  /** Sign the receipt for a confirmation `check` returned with no agent. Once, with the ORIGINAL `checkedAt`: the window is not extended. */
  bind(input: { address: string; confirmation: string; agent: string; audience: string }): Promise<MailboxBindResult>;
  /** Issuance side: verify the receipt for this agent, require it to commit to this address, and spend it once for `scope`. */
  useReceipt(input: { receipt: string; agent: string; address: string; scope: string }): Promise<MailboxReceiptUse>;
}
