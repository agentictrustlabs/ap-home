// THE A2A TASK DOOR'S AUTHORITY OBSERVATIONS (spec 450 M13, §4.2; aims-w2 H2) — what every act at this door rested on.
//
// The door decides twice for a delegated task: at ADMISSION (SendMessage / resubmit: the grant's revocation, the grant's
// signature, the message's signature) and at DISPATCH (the grant's revocation again, immediately before the handler
// runs — a2a RUNB-7). Both decisions read the chain through the estate's ACT reads (`cache.act`: fresh, never stored,
// keyed by the account's custody epoch) and nothing else: no reader at its default freshness, no raw `isRevoked` call,
// no fallback when the reads cannot be built (`actReadsOf` then answers with fail-closed observations, which refuse).
// ONE MECHANISM (ADR-0013): a favourable answer counts only with a CONFIRMED observation of that read; when the door
// cannot observe, it refuses.
//
// Every observation a decision rested on is collected for the call that made it (an AsyncLocalStorage per admission and
// per dispatch pass, so two requests interleaving in the object never share a list), recorded on the task (the
// object's storage, by task id), carried in the A2A ingress audit posture, and shown to the task's PARTIES on the task
// projection under `DOOR_OBSERVATIONS_METADATA` — never to a caller who was refused (a refusal stays one word).
import { AsyncLocalStorage } from 'node:async_hooks';
import { isConfirmedEvidence, observationAuditFields, type ActAuthorityReads, type AuthorityObservationV1 } from '@agenticprimitives/chain-state';
import type { Address, Hex } from 'viem';
import { AP_DELEGATED_TASK_EXTENSION } from '@agenticprimitives/a2a/standard';

/** Where a delegated task's projection carries the door's observations (a party's view only). */
export const DOOR_OBSERVATIONS_METADATA = 'urn:ap-home:a2a-door:authority-observations:v1';
/** The object-storage key of a task's door observations. */
export const doorObservationsKey = (taskId: string): string => `a2a:door-authority:${taskId.toLowerCase()}`;

/** One observation as the door records it: chain-state's flat audit fields (decimal strings for bigints). */
export type DoorObservationFields = Record<string, string | number | boolean | null>;
export interface DoorObservationsV1 {
  /** The reads the admission decision rested on (revocation and signature of the grant, signature of the message). */
  admission?: DoorObservationFields[];
  /** The revocation read made immediately before the handler ran. */
  dispatch?: DoorObservationFields[];
}

const collector = new AsyncLocalStorage<AuthorityObservationV1[]>();
/** Run `f` with a fresh observation list; every door read made inside it lands in `seen`. */
export function collectingObservations<T>(seen: AuthorityObservationV1[], f: () => Promise<T>): Promise<T> {
  return collector.run(seen, f);
}
/** The list of the call in progress (`undefined` outside a collected call). */
export const currentObservations = (): AuthorityObservationV1[] | undefined => collector.getStore();
const note = (o: AuthorityObservationV1): void => { collector.getStore()?.push(o); };

export const doorObservationFields = (o: AuthorityObservationV1): DoorObservationFields => observationAuditFields(o);

/**
 * The door's two chain checks over the ACT reads. Each read's observation is noted for the call in progress; an answer
 * whose observation is not confirmed (a fail-closed read, block 0, a zero hash) is the UNFAVOURABLE answer — revoked, or
 * not verified. There is no other source of an answer.
 */
export function observedDoorChecks(reads: ActAuthorityReads) {
  return {
    /** `true` ⇒ refuse: revoked, or the revocation could not be observed. */
    async isRevoked(delegator: Address, digest: Hex): Promise<boolean> {
      const r = await reads.isDelegationRevoked(delegator, digest);
      note(r.observation);
      return r.revoked || !isConfirmedEvidence(r.observation);
    },
    /** `true` only for a valid signature by a deployed signer, on a confirmed read. */
    async verifySignature(signer: Address, digest: Hex, signature: Hex): Promise<boolean> {
      const r = await reads.verifySignature({ signer, digest, signature });
      note(r.observation);
      return r.valid && r.deployed && isConfirmedEvidence(r.observation);
    },
  };
}

/**
 * The revocation read a dispatch made for `digest`, from the dispatch pass in progress: the LAST one for that grant (a2a
 * dispatches a pass's tasks one at a time and re-reads the grant immediately before its handler, so the last read of
 * this digest is this task's). `null` when none was made, or it is not confirmed — the act then does not run.
 */
export function dispatchRevocationRead(digest: Hex): AuthorityObservationV1 | null {
  const pass = collector.getStore() ?? [];
  for (let i = pass.length - 1; i >= 0; i--) {
    const o = pass[i]!;
    if (o.kind === 'revocation' && o.digest.toLowerCase() === digest.toLowerCase()) return isConfirmedEvidence(o) ? o : null;
  }
  return null;
}

/** The flat, hashable audit posture of the observations a door act rested on (spec 450 §9.1; the harness's shape). */
export function doorPosture(obs: readonly DoorObservationFields[], extra: Record<string, string | number | boolean | null>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = { ...extra, observations: obs.length };
  obs.forEach((o, i) => { for (const [k, v] of Object.entries(o)) out[`o${i}.${k}`] = v; });
  return out;
}

/** A delegated task projection with the door's observations attached (a task without the delegated-task extension is
 *  returned unchanged: it is not the door's). */
export function withDoorObservations<T extends { metadata?: Record<string, unknown> }>(task: T, recorded: DoorObservationsV1 | undefined): T {
  if (!recorded || task?.metadata?.[AP_DELEGATED_TASK_EXTENSION] === undefined) return task;
  return { ...task, metadata: { ...task.metadata, [DOOR_OBSERVATIONS_METADATA]: recorded } };
}
