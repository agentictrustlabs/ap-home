// THE ISSUER'S TWO CHAIN-SIDE PORTS for estate membership (apps/vault issuer-scheduled-publication.ts `submit` and
// `observe`; docs/runbooks/connect-credential-acts.md). Private issuer harness only. Pure over its ports, so every
// refusal is tested without a chain. Nothing here holds a key or decides who is a member.
//
//   submit   sends the status act's exact zero-value resolver call from the issuer's own agent, once. Before any
//            send it looks the commitment up on chain, then looks up its own earlier attempt in the issuer vault, and
//            after a send that resolved it reads the chain once more, so an act mined in this call is final in it. An
//            attempt is recorded BEFORE it is sent and names the account nonce it may use; the sender signs only an
//            operation carrying that nonce, so two attempts under one record cannot both execute.
//   observe  keeps an INDEPENDENT observer's signed read-back of the public status in the issuer vault and answers
//            its digest. It never reads the chain itself: the submitter reading its own write back is not a witness.
//            With no observer bound it answers null and delivery stays pending.
import { credentialDigestOf, type CredentialStatusHeadV1, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { statusCommitmentCall, type StatusProfile } from './issuer-publication-journal.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

type Publication = { operation: Hex32; head: CredentialStatusHeadV1; commitment: Hex32 };
type Call = { to: `0x${string}`; value: 0n; data: `0x${string}` };
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);

/** The one attempt in flight for a status act. Private to the issuer vault; it names no member and no credential. */
export interface StatusSubmissionV1 {
  type: 'EstateStatusSubmissionV1';
  issuer: string;
  operation: Hex32;
  commitment: Hex32;
  /** The issuer account's EntryPoint nonce this attempt may use, in decimal. */
  nonce: string;
  attempts: number;
  /** When this attempt was last handed to the sender, in ms. */
  sentAtMs: number;
}

export interface StatusSubmitterOptions {
  profile: StatusProfile;
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded'>;
  now(): number; // ms
  /** `createStatusFinalityReader` over the installation's approved RPC. Throws while a change is unfinalized or stale. */
  readFinal(): Promise<{ commitment: Hex32 }>;
  /** The resolver's value for the pinned predicate at the latest block, and the issuer account's EntryPoint nonce. */
  chain: { latest(): Promise<Hex32>; nonce(): Promise<bigint> };
  /** Send this call from the issuer's agent as ONE operation carrying exactly `nonce`; refuse (throw) if the account
   *  has moved past it. Resolves once mined; a throw leaves the attempt uncertain, never assumed unsent. */
  send(call: Call, nonce: bigint): Promise<void>;
  /** The same recorded attempt is handed to the sender again only after this long. Default two minutes. */
  resendAfterMs?: number;
  /** Attempts whose nonce was consumed without the commitment appearing (a reverted call). Default three; then held. */
  maxAttempts?: number;
}

/**
 * The issuer's transaction ceremony for one status act (`submit`). Answers `final` only when the approved reader sees
 * this exact commitment at a finalized block equal to the latest. Everything else is `pending`; the next call resumes
 * from the chain and the recorded attempt.
 */
export function createStatusSubmitter(options: StatusSubmitterOptions) {
  const { vault, now, chain } = options;
  const profile = Object.freeze({ ...options.profile });
  const owner = profile.issuer.toLowerCase(), issuer = 'eip155:' + profile.chainId + ':' + owner;
  const resendAfterMs = options.resendAfterMs ?? 120_000, maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isSafeInteger(resendAfterMs) || resendAfterMs < 1000 || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
    throw Error('invalid_status_submitter');
  const key = (operation: Hex32) => VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'submission:' + operation;

  return async function submit(publication: Publication): Promise<'final' | 'pending'> {
    const { operation, commitment } = publication;
    // The call is derived here from the head; a commitment that is not this head's is never sent.
    const call = statusCommitmentCall(profile, publication.head);
    if (!hash(operation) || call.commitment !== commitment) throw Error('status_submission_mismatch');

    // 1. The chain first. A finalized match is the only `final`; a latest match is this act already mined.
    const final = await options.readFinal().catch(() => null);
    if (final?.commitment === commitment) return 'final';
    if (await chain.latest() === commitment) return 'pending';

    // 2. Then the earlier attempt, if there is one.
    const nonce = await chain.nonce();
    const row = await vault.readStored(owner, key(operation));
    const kept = row?.data as StatusSubmissionV1 | undefined;
    if (row && (row.deleted || kept?.type !== 'EstateStatusSubmissionV1' || kept.issuer !== issuer || kept.operation !== operation ||
        kept.commitment !== commitment || !/^\d+$/.test(kept.nonce) || !Number.isSafeInteger(kept.attempts) || kept.attempts < 1 ||
        !Number.isSafeInteger(kept.sentAtMs))) throw Error('status_submission_invalid');
    const at = now();
    let next: StatusSubmissionV1;
    if (kept && BigInt(kept.nonce) === nonce) {
      // Its nonce is unused: the attempt may still be in flight. Only the SAME attempt may go again, and not yet.
      if (at - kept.sentAtMs < resendAfterMs) return 'pending';
      next = { ...kept, sentAtMs: at };
    } else if (kept && BigInt(kept.nonce) > nonce) {
      throw Error('status_submission_invalid'); // an account nonce never goes back
    } else {
      // No attempt, or its nonce was consumed without the commitment appearing: that attempt cannot land any more.
      if (kept && kept.attempts >= maxAttempts) return 'pending'; // held for the operator; nothing is sent
      next = { type: 'EstateStatusSubmissionV1', issuer, operation, commitment, nonce: nonce.toString(), attempts: (kept?.attempts ?? 0) + 1, sentAtMs: at };
    }
    // 3. Record, then send. A lost race means another caller holds this attempt; it sends, this one does not.
    try { await vault.writeGuarded(owner, key(operation), next, { expectRev: row?.rev ?? -1 }); }
    catch (e) { if (e instanceof VaultRevConflictError) return 'pending'; throw e; }
    try { await options.send({ to: call.to, value: 0n, data: call.data }, BigInt(next.nonce)); }
    catch { return 'pending'; /* uncertain: the record stands, and the next call reads the chain before anything else */ }
    // 4. The chain again (spec 466 L12). The sender resolves once the operation is mined, and often once the verified
    //    head has reached its block. Its answer is not taken: the same finality reading as step 1 is made again, and
    //    only this commitment at a finalized block is `final`. Without it a mined act waited a whole tick to be read.
    const after = await options.readFinal().catch(() => null);
    return after?.commitment === commitment ? 'final' : 'pending';
  };
}

export interface ObservationOptions {
  /** The issuer the receipts are about: `eip155:<chain>:<address>`. */
  issuer: string;
  /** `createIssuerStatusReceiptStore(...)`: it authenticates the observer's evidence before and after the write. */
  receipts: { retain(receipt: unknown): Promise<'recorded' | 'duplicate'> };
  /** The opaque on-chain commitment of a head, computed here: `statusCommitmentCall(profile, head).commitment`. */
  commitment(head: CredentialStatusHeadV1): Hex32;
  /** The independent observer's `IssuerStatusReadbackV1` for this publication, or null. An installation binding that
   *  reaches a separately operated observer; never this host's own reader. The observer is told ONLY the issuer, the
   *  sequence and the opaque commitment (Ring 0 spec 465 §6.2.1): not the credential count, not the inventory digest. */
  read(question: { issuer: string; sequence: number; commitment: Hex32 }): Promise<unknown | null>;
}

/**
 * `observe` over a bound observer: its read-back for exactly this head, kept in the issuer vault, as a digest. A
 * read-back for another issuer or sequence, one the receipt store refuses, or none at all is null: not observed.
 */
export function retainedObservation(options: ObservationOptions) {
  return async (head: CredentialStatusHeadV1): Promise<Hex32 | null> => {
    try {
      if (head.issuer !== options.issuer) return null;
      const commitment = options.commitment(structuredClone(head));
      if (!hash(commitment)) return null;
      // A new object with three members. The head itself (count, inventory digest) never reaches the port.
      const receipt = await options.read({ issuer: head.issuer, sequence: head.sequence, commitment }) as { issuer?: unknown; sequence?: unknown } | null;
      if (!receipt || typeof receipt !== 'object' || receipt.issuer !== head.issuer || receipt.sequence !== head.sequence) return null;
      await options.receipts.retain(receipt);
      return credentialDigestOf(receipt) as Hex32;
    } catch {
      return null;
    }
  };
}

/** `observe` for an installation with no independent observer: nothing is ever observed, so nothing is delivered. */
export const noObserver = async (_head: CredentialStatusHeadV1): Promise<Hex32 | null> => null;
