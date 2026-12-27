// HOW LONG EACH STAGE OF ONE REQUEST TOOK (Ring 0 spec 466 L11), for the authority, approver and signer Workers.
//
// One JSON line per request: the Worker, whether it answered, the total, and milliseconds by fixed stage name. The
// names are the ones below and the values are numbers, so nothing of a request (an address, a digest, a token, a
// credential) can be in the line. Stages that run beside each other each report their own time, so the stages of one
// request can add up to more than its total. A Worker's clock moves only when it waits for something, so a stage of
// pure computation reads 0.
export type StageWorker = 'authority' | 'approver' | 'signer';
export type StageName =
  // the authority: each judgement's grant (the approver's answer), evidence, delegation checks and exit comparison;
  // then the spend and the signature between them
  | 'first_grant' | 'first_evidence' | 'first_delegation' | 'first_exit' | 'second_grant' | 'second_evidence' | 'second_delegation' | 'second_exit'
  | 'spend' | 'signature'
  // the approver
  | 'head' | 'connection' | 'facet' | 'badge' | 'accreditation' | 'exit' | 'mandate'
  // the signer
  | 'evidence' | 'release' | 'key_service';

export interface StageClock {
  time<T>(stage: StageName, run: () => T | Promise<T>): Promise<T>;
  /** Write the line. Once per request. */
  end(ok: boolean): void;
}

export function stageClock(worker: StageWorker, log: (line: string) => void = (line) => console.log(line), now: () => number = Date.now): StageClock {
  const started = now();
  const stages: Partial<Record<StageName, number>> = {};
  return {
    async time(stage, run) {
      const at = now();
      try { return await run(); } finally { stages[stage] = (stages[stage] ?? 0) + now() - at; }
    },
    end(ok) { log(JSON.stringify({ kind: 'estate_issue_stages', worker, ok, ms: now() - started, stages })); },
  };
}

/** No clock was given: run the stage and report nothing. */
export const untimed: StageClock = { time: async (_stage, run) => run(), end: () => undefined };
