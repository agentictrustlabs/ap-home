// Spec 462 §6. Retain a verified public observation in the issuer's vault.
// The observer and authority ports are installation bindings, never request data.
import { credentialDigestOf, MAX_STATUS_LIST_VALIDITY_MS, parseEip155Caip10, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { VaultRevConflictError } from './db.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

const maxAgeMs = 5 * 60_000;
type Binding = Readonly<{ issuer: string; observerId: string; sequence: number; receiptDigest: Hex32 }>;

export interface IssuerStatusReceiptOptions {
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded'>;
  owner: string;
  chainId: number;
  observerId: string;
  now(): number;
  /** Check live authority and the exact vault entitlement before each access. */
  authorize(request: Binding & { phase: 'read' | 'write'; resource: string }): Promise<boolean>;
  /** Independently authenticate the approved operator's retained observation
   * and the latest finalized publication. Refuse local, conflicting or
   * unverifiable evidence, including after a restart. The reference is the
   * SHA-256 digest of the observer evidence, which stays with its operator. */
  verifyObserver(binding: Binding): Promise<(Binding & {
    observerRef: string; authenticated: boolean; independent: boolean;
    finalized: boolean; pending: boolean; observedAtMs: number; freshUntilMs: number;
  }) | null>;
  /** Why a receipt was not retained: one fixed word (spec 466 L1). The throw stays `status_receipt_refused`. */
  said?(word: 'receipt_readback_invalid' | 'receipt_window_closed' | 'receipt_denied' | 'receipt_evidence_mismatch' | 'receipt_record_mismatch'): void;
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('status_receipt_refused');
}

function exact(value: unknown, keys: string): asserts value is Record<string, unknown> {
  const fields = keys.split(' ');
  requireValid(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length && fields.every(name => {
      const d = Object.getOwnPropertyDescriptor(value, name);
      return d?.enumerable && 'value' in d;
    }));
}

const sha256 = (v: unknown): v is string => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v);
const uint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

// Snapshot only the public fields before the first asynchronous check. In
// particular no proof, list contents, credential slot or holder data belongs here.
function snapshot(value: unknown, subject: string) {
  exact(value, 'type issuer sequence revisionDigest listDigests issuedAt expiresAt observedAtMs');
  const { type, issuer, sequence, revisionDigest, listDigests, issuedAt, expiresAt, observedAtMs } = value;
  exact(listDigests, 'revocation suspension token');
  const { revocation, suspension, token } = listDigests;
  requireValid(type === 'IssuerStatusReadbackV1' && issuer === subject &&
    uint(sequence) && sequence > 0 && sha256(revisionDigest) && sha256(revocation) && sha256(suspension) && sha256(token) &&
    new Set([revisionDigest, revocation, suspension, token]).size === 4 &&
    uint(issuedAt) && uint(expiresAt) && issuedAt < expiresAt && uint(expiresAt * 1000) &&
    (expiresAt - issuedAt) * 1000 <= MAX_STATUS_LIST_VALIDITY_MS &&
    uint(observedAtMs) && issuedAt * 1000 <= observedAtMs && observedAtMs < expiresAt * 1000);
  return { type, issuer, sequence, revisionDigest, listDigests: { revocation, suspension, token },
    issuedAt, expiresAt, observedAtMs };
}

export function createIssuerStatusReceiptStore(options: IssuerStatusReceiptOptions) {
  const { vault, owner, chainId, observerId, now, authorize, verifyObserver } = options;
  requireValid(typeof owner === 'string' && /^0x[0-9a-f]{40}$/i.test(owner) && !/^0x0{40}$/i.test(owner) &&
    uint(chainId) && chainId > 0 && typeof observerId === 'string');
  const address = owner.toLowerCase();
  const issuer = 'eip155:' + chainId + ':' + address;
  const observer = parseEip155Caip10(observerId);
  requireValid(observer && uint(observer.chainId) && observer.chainId > 0 &&
    observerId === 'eip155:' + observer.chainId + ':' + observer.address.toLowerCase() &&
    observer.address.toLowerCase() !== address && !/^0x0{40}$/i.test(observer.address));
  let highest = 0;
  const say = (word: Parameters<NonNullable<IssuerStatusReceiptOptions['said']>>[0]) => { try { options.said?.(word); } catch { /* a word decides nothing */ } };
  /** `requireValid` with the word for this step. */
  function need(ok: unknown, word: Parameters<typeof say>[0]): asserts ok { if (!ok) { say(word); requireValid(false); } }

  async function retain(input: unknown): Promise<'recorded' | 'duplicate'> {
    let receipt: ReturnType<typeof snapshot>;
    try { receipt = snapshot(input, issuer); } catch (e) { say('receipt_readback_invalid'); throw e; }
    const { sequence, observedAtMs, expiresAt } = receipt;
    const receiptDigest = credentialDigestOf(receipt);
    const binding = Object.freeze({ issuer, observerId, sequence, receiptDigest });
    const resource = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + receiptDigest;
    let previous = observedAtMs;
    let lastEvidence = observedAtMs;
    let deadline = Math.min(expiresAt * 1000, observedAtMs + maxAgeMs);
    let observerRef: string | undefined;
    function clock() {
      const at = now();
      need(uint(at) && at >= previous && at < deadline && sequence >= highest, 'receipt_window_closed');
      previous = at;
      return at;
    }
    async function check(phase: 'read' | 'write') {
      clock();
      need(await authorize({ ...binding, phase, resource }) === true, 'receipt_denied');
      const evidence = await verifyObserver(binding);
      // No evidence: the verifier said its own word.
      requireValid(evidence);
      const at = clock();
      need(evidence.authenticated === true && evidence.independent === true &&
        evidence.finalized === true && evidence.pending === false && evidence.issuer === issuer &&
        evidence.sequence === sequence && evidence.receiptDigest === receiptDigest && evidence.observerId === observerId &&
        sha256(evidence.observerRef) && (!observerRef || observerRef === evidence.observerRef) &&
        uint(evidence.observedAtMs) && lastEvidence <= evidence.observedAtMs && evidence.observedAtMs <= at &&
        uint(evidence.freshUntilMs) && at < evidence.freshUntilMs &&
        evidence.freshUntilMs - evidence.observedAtMs <= maxAgeMs, 'receipt_evidence_mismatch');
      highest = sequence;
      lastEvidence = evidence.observedAtMs;
      deadline = Math.min(deadline, evidence.freshUntilMs);
      observerRef = evidence.observerRef;
      return observerRef;
    }

    const record = { receipt, observerId, observerRef: await check('read') };
    let stored = await vault.readStored(address, resource);
    if (stored === null) {
      await check('write');
      try {
        await vault.writeGuarded(address, resource, record, { expectRev: -1 });
        return 'recorded';
      } catch (error) {
        if (!(error instanceof VaultRevConflictError)) throw error;
        // Another writer won. Only an exact replay of the same evidence
        // succeeds. Never overwrite an observation or resurrect a tombstone.
        await check('read');
        stored = await vault.readStored(address, resource);
      }
    }
    try {
      requireValid(stored && !stored.deleted && stored.rev === 0);
      exact(stored.data, 'receipt observerId observerRef');
      requireValid(stored.data.observerId === observerId && stored.data.observerRef === observerRef &&
        credentialDigestOf(snapshot(stored.data.receipt, issuer)) === receiptDigest);
    } catch (e) { say('receipt_record_mismatch'); throw e; }
    await check('read');
    return 'duplicate';
  }

  return {
    async retain(input: unknown) {
      try { return await retain(input); }
      catch { throw Error('status_receipt_refused'); }
    },
  };
}
