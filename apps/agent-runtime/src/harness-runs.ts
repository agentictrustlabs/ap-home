// DURABLE RUNS — spec 350 W3, now the package's (spec 433 W1 step 1, census §2): the checkpoint shape, the turn
// merge, the expiry windows and THE LISTING RULE live in `@agenticprimitives/service-host`; this module binds the
// `RunStore` port to THIS Worker's Durable Object namespace (`A2A_TASKS`) and keeps the `(env, …)` signatures the
// routes call. The binding NAME lives here and only here — the package takes the namespace as a value.
//
// Why the checkpoint is DO-local (ADR-0055's test) and what a resume is NOT are said once, in the package.
import { internalHeaders } from './internal-marker.js';
import { durableObjectRunStore } from '@agenticprimitives/service-host/cloudflare';
import { completedStepsOf as completedOf, type HarnessRunCheckpointV1 as Checkpoint } from '@agenticprimitives/service-host';

export type { HarnessRunCheckpointV1, SuspendedRunV1, SelectedOfferBindingV1 } from '@agenticprimitives/service-host';
export { mergeTurn, isExpired, expiryFor, AWAIT_WINDOW_MS, RUN_TTL_MS, completedStepsOf, canceledRecord, openRunOnThread } from '@agenticprimitives/service-host';

export interface RunStoreEnv {
  A2A_TASKS: DurableObjectNamespace;
  [k: string]: unknown;
}

/** The store over this agent's own DO, in-Worker only (the marker is this Worker's). */
export const runStoreFor = (env: RunStoreEnv) => durableObjectRunStore(env.A2A_TASKS, () => internalHeaders(env as never));

/**
 * WHAT RAN, as a checkpoint keeps it (spec 370 P1; spec 448 rules 4 and 5). The plan and the completed steps come from the
 * record form (large results are references); the run's TAINT is written always — `false` included — because a row
 * without it resumes as tainted (an outbound step parks once more); and the obligations and a mid-unwind state, when the
 * loop returns them, travel back on the resume so a refusal after a wait still unwinds what ran.
 */
export function executedOf(
  recorded: { plan: unknown; [k: string]: unknown },
  live: { untrustedSeen?: boolean; obligations?: unknown[]; unwinding?: unknown; uncertain?: NonNullable<Checkpoint['executed']>['uncertain'] },
  /** An earlier turn of this run died after claiming it: kept until the run ends (step-lifecycle.md §4). */
  interrupted = false,
): NonNullable<Checkpoint['executed']> {
  return {
    plan: recorded.plan as never,
    completed: completedOf(recorded as never),
    untrustedSeen: live.untrustedSeen === true,
    ...(live.obligations?.length ? { obligations: live.obligations as never } : {}),
    ...(live.unwinding ? { unwinding: live.unwinding as never } : {}),
    // THE STEP THIS RUN MAY HAVE PERFORMED (`RunResult.uncertain`, orchestration `docs/step-lifecycle.md` §4), handed back
    // unchanged: with it no resume ends the run over that step.
    ...(live.uncertain ? { uncertain: live.uncertain } : {}),
    ...(interrupted ? { interrupted: true as const } : {}),
  };
}

/**
 * CLAIM THE RUN BEFORE A TURN RUNS ANYTHING (spec 448 rule 4, I4; REVIEW L-4) — the minimal fence. A turn that resumes a
 * parked run first writes the checkpoint it loaded as that run's NEXT generation; the task object accepts only the
 * immediate successor, so of two turns that loaded the same checkpoint (the Home and a connected client, a double click)
 * exactly one claims it and the other runs nothing — an uncounted step is not performed twice by two resumes. The claiming
 * turn's later writes are fenced to it and a turn that dies leaves the row in flight: `run-turn.ts` holds the whole of it.
 */
export async function claimRunForTurn(store: { save(cp: Checkpoint): Promise<unknown> }, loaded: Checkpoint, mark: { inFlight?: true } = {}): Promise<boolean> {
  try {
    await store.save({ ...loaded, generation: (loaded.generation ?? 0) + 1, ...mark });
    return true;
  } catch (e) {
    if (/advanced or finished by another turn/.test(e instanceof Error ? e.message : String(e))) return false;
    throw e;
  }
}
