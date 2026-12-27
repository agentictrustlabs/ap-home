'use client';
// THE EARLIER ASK A NEW ONE WAITS FOR. Her agent refused to act because an earlier run may already have acted and nobody has
// said how it ended. Each is shown with what she asked, and the two ways on: continue it (the agent finds out what happened
// before it does anything more) or cancel it.
import type { Address } from '@agenticprimitives/types';
import type { UnsettledRun } from '../../../home/ask';
import { relativeLabel } from '../../../ui';
import { RunControls } from './RunControls';

export function UnsettledRuns({ runs, token, addressee, onContinue }: { runs: readonly UnsettledRun[]; token: string; addressee: Address; onContinue: (runRef: string) => void }) {
  return (
    <div data-testid="ask-unsettled">
      {runs.map((r) => (
        <div key={r.runRef} style={{ marginTop: 8 }}>
          <div>“{r.message}”</div>
          <div className="ui-meta" style={{ marginBottom: 4 }}>
            {r.inFlight ? 'Still running, or stopped part way.' : 'Waiting for you to say whether it happened.'} Last update: {relativeLabel(r.updatedAt)}.
          </div>
          <RunControls token={token} addressee={addressee} runRef={r.runRef} compact unsettled onContinue={onContinue} />
        </div>
      ))}
    </div>
  );
}
