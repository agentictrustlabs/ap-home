// Spec 465 §6.3 rule 2 (H4). The mailbox challenge's state and its bindings.
//
// `MailboxChallengeDO`: one object per address commitment. It holds a keyed digest of one code in flight, the
// tries, and an expiry; and, for a first-time person, one confirmation waiting to be bound to an agent. This is serving-plane state (ADR-0055): a wipe loses only codes people have not typed
// yet, and they ask for another. Nothing here is a record of a person.
//
// `MailboxReceiptLedgerDO`: one object per receipt `jti`. It remembers which purposes have spent the receipt
// until the receipt ends. A wipe inside those 300 seconds would let a receipt be spent again for the same
// purpose, so an issuer still runs its own evidence ledger; this one closes the replay across requests.
import { DurableObject } from 'cloudflare:workers';
import { createAkcsEs256Signer } from '@agenticprimitives/key-custody';
import { agenticKmsConfig } from '../akcs.js';
import {
  b64urlDecode, b64urlEncode, parseMailboxReceiptKey, type MailboxReceiptLedger,
} from '@ap-home/shared/mailbox-receipt';
import {
  createMailboxChallenge, mailboxAddressCommitment, normalizeMailboxAddress, webCryptoMailboxSigner,
  mailboxRecordEnd, type MailboxBindResult, type MailboxChallenge, type MailboxChallengeStorage, type MailboxCheckResult, type MailboxStoredRecord,
  type MailboxMailPort, type MailboxReceiptSigner, type MailboxStartResult,
} from './mailbox-challenge.js';

interface ObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  setAlarm(at: number): Promise<void>;
}
interface ObjectNamespace<T> { idFromName(name: string): unknown; get(id: unknown): T }

export interface MailboxChallengeEnv {
  MAILBOX_CHALLENGES: ObjectNamespace<Pick<MailboxChallengeDO, 'start' | 'check' | 'bind'>>;
  MAILBOX_RECEIPTS: ObjectNamespace<Pick<MailboxReceiptLedgerDO, 'consume'>>;
  /** Cloudflare Email Service binding (`[[send_email]]`). */
  SEND_EMAIL: { send(message: { to: string; from: { email: string; name?: string }; subject: string; text: string; html?: string }): Promise<unknown> };
  EMAIL_FROM: string;
  /** The name the mail is signed with. Supplied by the estate: this code names no product. */
  MAIL_BRAND: string;
  MAILBOX_ESTATE: string;
  MAILBOX_ORIGIN: string;
  MAILBOX_AUDIENCE: string;
  /** Secret. At least 32 random bytes, base64url. Keys the address commitment and the code digest. */
  MAILBOX_COMMITMENT_KEY: string;
  /** The receipt key's public JWK. The same value every consumer pins. */
  MAILBOX_RECEIPT_JWK: string;
  /** `worker-key` or `key-service`. There is no default: an estate says which. */
  MAILBOX_RECEIPT_SIGNER: string;
  /** Secret, `worker-key` only: the receipt key's private JWK. Imported non-extractable, used only to sign receipts. */
  MAILBOX_RECEIPT_PRIVATE_JWK?: string;
  /** `key-service` only: this Worker's own caller and its one key. */
  AKCS_BASE_URL?: string;
  AKCS_TENANT_ID?: string;
  AKCS_MAILBOX_TOKEN?: string;
  AKCS_MAILBOX_KEY_ID?: string;
  AKCS_ACCEPTED_PROTECTION_LEVELS?: string;
  /** `key-service` only: the evidence side that releases a signature for one receipt's bytes. */
  MAILBOX_EVIDENCE?: { receiptEvidence(input: { digest: string }): Promise<{ evidenceToken: string; audience: string }> };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function mailboxMail(env: Pick<MailboxChallengeEnv, 'SEND_EMAIL' | 'EMAIL_FROM' | 'MAIL_BRAND'>): MailboxMailPort {
  const from = env.EMAIL_FROM?.trim();
  const brand = env.MAIL_BRAND?.trim();
  if (!env.SEND_EMAIL || !from || !brand) throw Error('mailbox challenge: mail is not configured');
  return {
    async send({ to, code, expiresInSeconds }) {
      const minutes = Math.round(expiresInSeconds / 60);
      // The caller learns only `mail_unavailable`. The operator's log gets the provider's reason, never the address or code.
      try {
        await env.SEND_EMAIL.send({
          to, from: { email: from, name: brand },
          subject: `${code} is your ${brand} sign-in code`,
          text: `Your ${brand} sign-in code is ${code}. It expires in ${minutes} minutes.`,
          html: `<div style="font-family:system-ui,sans-serif;max-width:440px;margin:auto;padding:24px">
  <p style="font-size:13px;color:#6b7280;margin:0 0 16px">${esc(brand)}</p>
  <p style="font-size:15px">Your sign-in code:</p>
  <p style="font-size:30px;font-weight:700;letter-spacing:4px;margin:8px 0">${code}</p>
  <p style="font-size:13px;color:#6b7280">Expires in ${minutes} minutes.</p>
  <p style="font-size:12px;color:#9ca3af;margin-top:24px">If you didn't request this, you can ignore this email.</p></div>`,
        });
      } catch (e) {
        const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        console.warn('[mailbox-challenge] mail not accepted: ' + why.replace(/[\w.+-]+@[\w.-]+/g, '<address>').replace(/\d{6}/g, '<code>').slice(0, 300));
        throw e;
      }
    },
  };
}

/** The Worker-held signer: a P-256 private JWK from a secret, imported so that it can sign and cannot be read back. */
export async function workerKeyMailboxSigner(privateJwk: string | undefined): Promise<MailboxReceiptSigner> {
  let jwk: Record<string, unknown>;
  try { jwk = JSON.parse(privateJwk ?? ''); } catch { throw Error('mailbox challenge: the receipt private key is not JSON'); }
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') throw Error('mailbox challenge: the receipt private key is not a P-256 private JWK');
  const { kty, crv, x, y, d } = jwk as { kty: string; crv: string; x: string; y: string; d: string };
  const key = await crypto.subtle.importKey('jwk', { kty, crv, x, y, d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return webCryptoMailboxSigner(key);
}

/**
 * The key-service signer: the same custody client the issuer Workers use (`createAkcsEs256Signer`), under
 * `ES256_SHA256`, which the key service releases only against bound evidence for the exact digest. The key
 * service has no rule for this record type today, so this path needs an evidence side that mints one
 * (`MAILBOX_EVIDENCE`) before an estate can choose it.
 */
export async function keyServiceMailboxSigner(env: MailboxChallengeEnv): Promise<MailboxReceiptSigner> {
  const evidence = env.MAILBOX_EVIDENCE;
  const keyId = env.AKCS_MAILBOX_KEY_ID?.trim();
  if (!evidence || !keyId || !env.AKCS_MAILBOX_TOKEN?.trim()) throw Error('mailbox challenge: the key-service signer is not configured');
  const signer = await createAkcsEs256Signer(
    agenticKmsConfig({ ...env, AKCS_TOKEN: env.AKCS_MAILBOX_TOKEN }),
    { keyId, signingPurpose: 'ES256_SHA256', evidence: async ({ digest }) => evidence.receiptEvidence({ digest: b64urlEncode(digest) }) },
  );
  return { sign: (message) => signer.sign(message) };
}

export async function mailboxSigner(env: MailboxChallengeEnv): Promise<MailboxReceiptSigner> {
  if (env.MAILBOX_RECEIPT_SIGNER === 'worker-key') return workerKeyMailboxSigner(env.MAILBOX_RECEIPT_PRIVATE_JWK);
  if (env.MAILBOX_RECEIPT_SIGNER === 'key-service') return keyServiceMailboxSigner(env);
  throw Error('mailbox challenge: MAILBOX_RECEIPT_SIGNER must be worker-key or key-service');
}

export function mailboxCommitmentKey(env: Pick<MailboxChallengeEnv, 'MAILBOX_COMMITMENT_KEY'>): Uint8Array {
  let key: Uint8Array;
  try { key = b64urlDecode(env.MAILBOX_COMMITMENT_KEY?.trim() ?? ''); } catch { throw Error('mailbox challenge: the commitment key is not base64url'); }
  if (key.length < 32) throw Error('mailbox challenge: the commitment key is shorter than 32 bytes');
  return key;
}

/** The pins, the key and the ports from a Worker's variables. Throws on anything missing: there is no default. */
export function mailboxChallengeFromEnv(env: MailboxChallengeEnv, storage: MailboxChallengeStorage): MailboxChallenge {
  const publicKey = parseMailboxReceiptKey(env.MAILBOX_RECEIPT_JWK);
  if (!publicKey) throw Error('mailbox challenge: MAILBOX_RECEIPT_JWK is not a P-256 public JWK');
  let signer: Promise<MailboxReceiptSigner> | undefined;
  return createMailboxChallenge({
    estate: env.MAILBOX_ESTATE, origin: env.MAILBOX_ORIGIN, audience: env.MAILBOX_AUDIENCE,
    publicKey, commitmentKey: mailboxCommitmentKey(env),
  }, {
    storage,
    now: () => Math.floor(Date.now() / 1000),
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    mail: mailboxMail(env),
    signer: { sign: async (message) => (await (signer ??= mailboxSigner(env))).sign(message) },
  });
}

/** The DO name for an address: its commitment, so no plain hash of an address names an object. */
export async function mailboxObjectName(env: Pick<MailboxChallengeEnv, 'MAILBOX_COMMITMENT_KEY' | 'MAILBOX_ESTATE'>, address: string): Promise<string | null> {
  const a = normalizeMailboxAddress(address);
  return a ? mailboxAddressCommitment(mailboxCommitmentKey(env), env.MAILBOX_ESTATE, a) : null;
}

/** One slot of object storage as the module's storage port. The object is already per address, so the key is fixed. */
export function objectChallengeStorage(storage: ObjectStorage): MailboxChallengeStorage {
  return {
    get: async (key) => (await storage.get<MailboxStoredRecord>(slotOf(key))) ?? null,
    async put(key, record) {
      await storage.put(slotOf(key), record);
      await armAlarm(storage);
    },
    delete: async (key) => void (await storage.delete(slotOf(key))),
  };
}

const SLOTS = ['challenge', 'confirmed'] as const;
const slotOf = (key: string): (typeof SLOTS)[number] => (key.startsWith('confirmed:') ? 'confirmed' : 'challenge');

/** Forget what has ended and wake again for what has not. */
async function armAlarm(storage: ObjectStorage, now = Math.floor(Date.now() / 1000)): Promise<void> {
  let next = Infinity;
  for (const slot of SLOTS) {
    const record = await storage.get<MailboxStoredRecord>(slot);
    if (!record) continue;
    const end = mailboxRecordEnd(record);
    if (end <= now) await storage.delete(slot);
    else next = Math.min(next, end);
  }
  if (Number.isFinite(next)) await storage.setAlarm((next + 1) * 1000);
}

export class MailboxChallengeDO extends DurableObject<MailboxChallengeEnv> {
  #challenge?: MailboxChallenge;
  #service(): MailboxChallenge {
    const storage = (this.ctx as unknown as { storage: ObjectStorage }).storage;
    return (this.#challenge ??= mailboxChallengeFromEnv(this.env, objectChallengeStorage(storage)));
  }
  async start(input: { address: string; audience: string }): Promise<MailboxStartResult> {
    return this.#service().start(input);
  }
  async check(input: { address: string; code: string; agent: string | null; audience: string }): Promise<MailboxCheckResult> {
    return this.#service().check(input);
  }
  async bind(input: { address: string; confirmation: string; agent: string; audience: string }): Promise<MailboxBindResult> {
    return this.#service().bind(input);
  }
  /** A code nobody typed, and a confirmation nobody bound, are forgotten at their end. */
  override async alarm(): Promise<void> {
    await armAlarm((this.ctx as unknown as { storage: ObjectStorage }).storage);
  }
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
}

/** The durable single-use ledger over one object's storage: one key per scope. */
export function objectReceiptLedger(storage: ObjectStorage, now: () => number): { consume(entry: { scope: string; exp: number }): Promise<boolean> } {
  return {
    async consume({ scope, exp }) {
      if (typeof scope !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(scope) || !Number.isSafeInteger(exp) || exp <= now()) return false;
      if ((await storage.get<number>(`spent:${scope}`)) !== undefined) return false;
      await storage.put(`spent:${scope}`, exp);
      await storage.setAlarm((exp + 60) * 1000);
      return true;
    },
  };
}

export class MailboxReceiptLedgerDO extends DurableObject<MailboxChallengeEnv> {
  async consume(entry: { scope: string; exp: number }): Promise<boolean> {
    const storage = (this.ctx as unknown as { storage: ObjectStorage }).storage;
    return objectReceiptLedger(storage, () => Math.floor(Date.now() / 1000)).consume(entry);
  }
  override async alarm(): Promise<void> {
    await (this.ctx as unknown as { storage: ObjectStorage }).storage.deleteAll();
  }
  override async fetch(): Promise<Response> { return new Response(null, { status: 404 }); }
}

/** The shared ledger interface over the ledger objects, for a consumer in this Worker. */
export function durableMailboxReceiptLedger(env: Pick<MailboxChallengeEnv, 'MAILBOX_RECEIPTS'>): MailboxReceiptLedger {
  return {
    async consume({ scope, jti, exp }) {
      if (typeof jti !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(jti)) return false;
      return env.MAILBOX_RECEIPTS.get(env.MAILBOX_RECEIPTS.idFromName(jti)).consume({ scope, exp });
    },
  };
}
