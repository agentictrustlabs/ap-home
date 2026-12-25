// Spec 465 §6.3 rule 2 (work package H4). The mailbox challenge, outside the Home's server.
//
// The Home relays an address at `start` and what the person typed at `check`. It never holds the expected code:
// the code is made here, mailed from here, and kept only as a keyed digest. A correct code yields a signed
// receipt (`MailboxChallengeReceiptV1`, apps/shared/src/mailbox-receipt.ts) that sign-in and issuance both read.
//
// This module is pure over its ports (storage, clock, random, mail, signer). The Durable Object beside it binds
// them. Times are unix seconds.
//
// THE COMMITMENT. No address commitment scheme existed in this repository to reuse: the federation's holder code
// keeps `digest({email, salt: releaseId})` as private state and never publishes it. A receipt travels, so its
// commitment is HMAC-SHA-256 of the normalised address under a per-estate secret that only this service holds.
// A reader of a receipt cannot recover the address and cannot test a guess without that secret.
import {
  MAILBOX_RECEIPT_TTL, MAILBOX_RECEIPT_TYPE, MAILBOX_RULE_ID,
  b64urlDecode, b64urlEncode, isMailboxReceiptKey, mailboxReceiptSigningInput, receiptAgent, verifyMailboxReceipt,
  type MailboxBindResult, type MailboxChallengeReceiptV1, type MailboxCheckResult, type MailboxReceiptKey, type MailboxStartResult,
} from '@ap-home/shared/mailbox-receipt';

/** Seconds a mailed code can be typed. */
export const MAILBOX_CODE_TTL = 300;
export const MAILBOX_MAX_TRIES = 5;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** The address as sign-in normalises it (email-start.ts): trimmed and lowercased, or null when it is not one. */
export function normalizeMailboxAddress(address: unknown): string | null {
  const a = typeof address === 'string' ? address.trim().toLowerCase() : '';
  return a.length <= 320 && EMAIL_RE.test(a) ? a : null;
}

async function hmac(key: Uint8Array, text: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text) as BufferSource));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

/** HMAC-SHA-256(key, "ap-mailbox-commitment-v1\n" estate "\n" address), base64url. `address` must be normalised. */
export async function mailboxAddressCommitment(key: Uint8Array, estate: string, address: string): Promise<string> {
  return b64urlEncode(await hmac(key, `ap-mailbox-commitment-v1\n${estate}\n${address}`));
}

/** Does this receipt commit to this address? Only the holder of the commitment key can answer. */
export async function mailboxAddressMatches(key: Uint8Array, receipt: Pick<MailboxChallengeReceiptV1, 'estate' | 'addressCommitment'>, address: string): Promise<boolean> {
  const a = normalizeMailboxAddress(address);
  if (!a || typeof receipt?.estate !== 'string' || typeof receipt.addressCommitment !== 'string') return false;
  let claimed: Uint8Array;
  try { claimed = b64urlDecode(receipt.addressCommitment); } catch { return false; }
  return equalBytes(await hmac(key, `ap-mailbox-commitment-v1\n${receipt.estate}\n${a}`), claimed);
}

/** What is stored for a challenge in flight. Never the code and never the address. */
export interface MailboxChallengeRecord {
  salt: string;
  /** HMAC-SHA-256 over the salt, the address commitment and the code, base64url. */
  digest: string;
  tries: number;
  expiresAt: number;
}

/**
 * What is stored after a correct code that named no agent: the address is confirmed and waits, for what is left of
 * 300 seconds, for the agent to exist. The commitment, the audience, the time, and a keyed digest of the handle.
 */
export interface MailboxConfirmedRecord {
  commitment: string;
  audience: string;
  checkedAt: number;
  /** HMAC-SHA-256 over the commitment and the handle, base64url. The handle itself is returned once and not kept. */
  handleDigest: string;
}

export type MailboxStoredRecord = MailboxChallengeRecord | MailboxConfirmedRecord;

/** Two slots per address: the commitment (a code in flight) and `confirmed:` + the commitment. */
export interface MailboxChallengeStorage {
  get(key: string): Promise<MailboxStoredRecord | null>;
  put(key: string, record: MailboxStoredRecord): Promise<void>;
  delete(key: string): Promise<void>;
}

export const confirmedKey = (commitment: string): string => `confirmed:${commitment}`;
const isChallenge = (r: MailboxStoredRecord | null): r is MailboxChallengeRecord => !!r && 'digest' in r;
const isConfirmed = (r: MailboxStoredRecord | null): r is MailboxConfirmedRecord => !!r && 'handleDigest' in r;
/** When a stored record stops being useful, for the adapter that forgets it. */
export const mailboxRecordEnd = (r: MailboxStoredRecord): number => ('digest' in r ? r.expiresAt : r.checkedAt + MAILBOX_RECEIPT_TTL);

export interface MailboxMailPort {
  /** Deliver the code. Throw when the provider did not accept it. */
  send(message: { to: string; code: string; expiresInSeconds: number }): Promise<void>;
}

export interface MailboxReceiptSigner {
  /** ES256 over the message: raw `r || s`, 64 bytes. */
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface MailboxChallengeConfig {
  estate: string;
  origin: string;
  audience: string;
  /** The public half of the receipt key. A signature that does not verify under it is never returned. */
  publicKey: MailboxReceiptKey;
  /** At least 32 bytes, per estate, held only here. Keys the address commitment and the code digest. */
  commitmentKey: Uint8Array;
}

export interface MailboxChallengePorts {
  storage: MailboxChallengeStorage;
  /** Unix seconds. */
  now(): number;
  random(bytes: number): Uint8Array;
  mail: MailboxMailPort;
  signer: MailboxReceiptSigner;
}

export type { MailboxBindRefusal, MailboxBindResult, MailboxCheckRefusal, MailboxCheckResult, MailboxStartRefusal, MailboxStartResult } from '@ap-home/shared/mailbox-receipt';

export interface MailboxChallenge {
  start(input: { address: string; audience: string }): Promise<MailboxStartResult>;
  check(input: { address: string; code: string; agent: string | null; audience: string }): Promise<MailboxCheckResult>;
  bind(input: { address: string; confirmation: string; agent: string; audience: string }): Promise<MailboxBindResult>;
}

/** Six digits, uniform: values past the last whole million are drawn again. */
function newCode(random: (bytes: number) => Uint8Array): string {
  for (;;) {
    const b = random(4);
    if (b.length !== 4) throw Error('random port returned the wrong length');
    const n = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
    if (n < 4_294_000_000) return (n % 1_000_000).toString().padStart(6, '0');
  }
}

export function createMailboxChallenge(config: MailboxChallengeConfig, ports: MailboxChallengePorts): MailboxChallenge {
  const { estate, origin, audience, publicKey, commitmentKey } = config;
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(estate)) throw Error('mailbox challenge: estate is not an estate id');
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin) throw Error('mailbox challenge: origin is not an https origin');
  if (!audience || audience.length > 256) throw Error('mailbox challenge: audience is missing');
  if (!isMailboxReceiptKey(publicKey)) throw Error('mailbox challenge: receipt key is not a P-256 public key');
  if (!(commitmentKey instanceof Uint8Array) || commitmentKey.length < 32) throw Error('mailbox challenge: commitment key is shorter than 32 bytes');

  const codeDigest = async (salt: string, commitment: string, code: string) =>
    hmac(commitmentKey, `ap-mailbox-code-v1\n${salt}\n${commitment}\n${code}`);
  const handleDigest = async (commitment: string, handle: string) =>
    hmac(commitmentKey, `ap-mailbox-confirmation-v1\n${commitment}\n${handle}`);

  /** Sign a receipt for a check made at `checkedAt`. Null when the signer fails or signs with another key. */
  const signReceipt = async (commitment: string, agent: string, checkedAt: number): Promise<string | null> => {
    const receipt: MailboxChallengeReceiptV1 = {
      type: MAILBOX_RECEIPT_TYPE, estate, origin, audience, addressCommitment: commitment, agent,
      ruleId: MAILBOX_RULE_ID, checkedAt, exp: checkedAt + MAILBOX_RECEIPT_TTL, jti: b64urlEncode(ports.random(16)),
    };
    const signingInput = mailboxReceiptSigningInput(receipt);
    try {
      const signature = await ports.signer.sign(new TextEncoder().encode(signingInput));
      const jws = `${signingInput}.${b64urlEncode(signature)}`;
      // Never hand out a receipt the pinned key would not verify (a signer configured with another key).
      const verdict = await verifyMailboxReceipt(jws, { key: publicKey, estate, origin, audience, agent, now: checkedAt });
      return verdict.ok ? jws : null;
    } catch {
      return null;
    }
  };

  return {
    async start(input) {
      const address = normalizeMailboxAddress(input?.address);
      if (!address) return { ok: false, reason: 'invalid_address' };
      if (input.audience !== audience) return { ok: false, reason: 'audience_mismatch' };
      const key = await mailboxAddressCommitment(commitmentKey, estate, address);
      const code = newCode(ports.random);
      const salt = b64urlEncode(ports.random(16));
      const expiresAt = ports.now() + MAILBOX_CODE_TTL;
      // A new start replaces whatever was in flight: the earlier code stops working and the tries start again.
      await ports.storage.put(key, { salt, digest: b64urlEncode(await codeDigest(salt, key, code)), tries: 0, expiresAt });
      try {
        await ports.mail.send({ to: address, code, expiresInSeconds: MAILBOX_CODE_TTL });
      } catch {
        await ports.storage.delete(key);
        return { ok: false, reason: 'mail_unavailable' };
      }
      return { ok: true, expiresAt };
    },

    async check(input) {
      const address = normalizeMailboxAddress(input?.address);
      if (!address) return { ok: false, reason: 'invalid_address' };
      if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) return { ok: false, reason: 'invalid_code' };
      if (input.audience !== audience) return { ok: false, reason: 'audience_mismatch' };
      const agent = input.agent === null ? null : receiptAgent(input.agent);
      if (input.agent !== null && !agent) return { ok: false, reason: 'invalid_agent' };

      const key = await mailboxAddressCommitment(commitmentKey, estate, address);
      const record = await ports.storage.get(key);
      if (!isChallenge(record)) return { ok: false, reason: 'no_challenge' };
      const now = ports.now();
      if (now >= record.expiresAt) {
        await ports.storage.delete(key);
        return { ok: false, reason: 'expired' };
      }
      if (record.tries >= MAILBOX_MAX_TRIES) {
        await ports.storage.delete(key);
        return { ok: false, reason: 'too_many_tries' };
      }
      // The try is counted before anything is compared.
      const tries = record.tries + 1;
      await ports.storage.put(key, { ...record, tries });
      let stored: Uint8Array;
      try { stored = b64urlDecode(record.digest); } catch { stored = new Uint8Array(0); }
      if (!equalBytes(await codeDigest(record.salt, key, input.code), stored)) {
        if (tries >= MAILBOX_MAX_TRIES) {
          await ports.storage.delete(key);
          return { ok: false, reason: 'too_many_tries' };
        }
        return { ok: false, reason: 'wrong_code' };
      }
      // Single use: the record is gone before anything is signed, so a failed signature still spends the code.
      await ports.storage.delete(key);
      if (!agent) {
        // No agent yet. Nothing is signed: the address waits, confirmed, for `bind`. A second such check replaces it.
        const confirmation = b64urlEncode(ports.random(16));
        await ports.storage.put(confirmedKey(key), {
          commitment: key, audience, checkedAt: now, handleDigest: b64urlEncode(await handleDigest(key, confirmation)),
        });
        return { ok: true, receipt: null, confirmation, checkedAt: now };
      }
      const jws = await signReceipt(key, agent, now);
      return jws ? { ok: true, receipt: jws } : { ok: false, reason: 'signer_unavailable' };
    },

    async bind(input) {
      const address = normalizeMailboxAddress(input?.address);
      if (!address) return { ok: false, reason: 'invalid_address' };
      const agent = typeof input.agent === 'string' ? receiptAgent(input.agent) : null;
      if (!agent) return { ok: false, reason: 'invalid_agent' };
      if (input.audience !== audience) return { ok: false, reason: 'audience_mismatch' };
      const commitment = await mailboxAddressCommitment(commitmentKey, estate, address);
      const slot = confirmedKey(commitment);
      const record = await ports.storage.get(slot);
      if (!isConfirmed(record) || record.commitment !== commitment) return { ok: false, reason: 'no_confirmation' };
      if (record.audience !== input.audience) return { ok: false, reason: 'audience_mismatch' };
      if (ports.now() >= record.checkedAt + MAILBOX_RECEIPT_TTL) {
        await ports.storage.delete(slot);
        return { ok: false, reason: 'expired' };
      }
      let stored: Uint8Array;
      try { stored = b64urlDecode(record.handleDigest); } catch { stored = new Uint8Array(0); }
      const handle = typeof input.confirmation === 'string' ? input.confirmation : '';
      if (!equalBytes(await handleDigest(commitment, handle), stored)) return { ok: false, reason: 'wrong_confirmation' };
      // Exactly once: the confirmation is gone before anything is signed. The receipt keeps the ORIGINAL time.
      await ports.storage.delete(slot);
      const jws = await signReceipt(commitment, agent, record.checkedAt);
      return jws ? { ok: true, receipt: jws } : { ok: false, reason: 'signer_unavailable' };
    },
  };
}

/** The storage port over a plain map, for tests. */
export function memoryMailboxChallengeStorage(): MailboxChallengeStorage & { size(): number } {
  const m = new Map<string, MailboxStoredRecord>();
  return {
    get: async (k) => { const r = m.get(k); return r ? { ...r } : null; },
    put: async (k, r) => void m.set(k, { ...r }),
    delete: async (k) => void m.delete(k),
    size: () => m.size,
  };
}

/** A signer over a WebCrypto P-256 private key. The Worker-held alternative imports its key non-extractable. */
export function webCryptoMailboxSigner(privateKey: CryptoKey): MailboxReceiptSigner {
  return {
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, message as BufferSource));
    },
  };
}
