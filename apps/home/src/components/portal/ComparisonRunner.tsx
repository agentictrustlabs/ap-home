'use client';
// The public page does not mount a job client or request session credentials.
import React from 'react';
import { Section, Card, KeyValue, Button, Chip, Mono, Note } from '../../ui';
import { StatePill } from './StatePill';
import { stateOf } from '../../home/run-state';
import type { ExperimentProgressV1 } from '../../home/experiments';

export function ComparisonRunner() {
  return (
    <Card quiet testId="comparison-runner">
      <Note>
        <strong>Experiment runner unavailable.</strong> This build cannot accept files or start jobs.
        {' '}<a href="/developer/evals/skills">View the illustrative report</a> or browse
        {' '}<a href="/connect/eval-sets">the example catalog</a>.
      </Note>
    </Card>
  );
}

// Display existing report data without fetching or scoring it.
const TASK_STATE: Record<ExperimentProgressV1['status'], string> = { queued: 'submitted', running: 'working', done: 'completed', failed: 'failed', cancelled: 'canceled' };

export function ExperimentProgress({ progress, onCancel }: { progress: ExperimentProgressV1; onCancel?: () => Promise<void> }) {
  const live = progress.status === 'queued' || progress.status === 'running';
  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
  return (
    <Section title={<span>Experiment <Mono>{progress.planId}</Mono></span>} testId="comparison-runner-progress" aside={<StatePill state={stateOf({ kind: 'task', state: TASK_STATE[progress.status] })} native={progress.status} compact />}>
      <Card quiet>
        <KeyValue rows={[
          ['Cases', <span key="c">{progress.done} of {progress.total} ({pct}%){progress.failed ? `, ${progress.failed} failed` : ''}</span>],
          ['By verdict', <span key="v">{Object.entries(progress.byOutcome).sort().map(([k, n]) => <Chip key={k} tone={k === 'tp' || k === 'tn' ? 'ok' : k === 'failed' || k === 'unreadable' ? 'danger' : 'warn'}>{k} {n}</Chip>)}</span>],
          ...(progress.startedAt ? [['Started', progress.startedAt] as [string, string]] : []),
          ...(progress.finishedAt ? [['Finished', progress.finishedAt] as [string, string]] : []),
          ...(progress.error ? [['Error', progress.error] as [string, string]] : []),
        ]} />
        {live && onCancel ? <Button size="sm" variant="ghost" onClick={() => void onCancel()}>Cancel</Button> : null}
      </Card>
      {progress.recent.length ? (
        <Card title="Newest runs" quiet>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>case</th><th>arm</th><th>repeat</th><th>verdict</th><th>chosen</th><th>ms</th></tr></thead>
            <tbody>{progress.recent.map((r) => <tr key={`${r.intentId}-${r.variant}-${r.repeat}`}><td><Mono>{r.intentId}</Mono></td><td>{r.variant}</td><td>{r.repeat}</td><td>{r.outcome ?? r.status}</td><td>{r.selected.map((s) => s.split('/').pop()).join(', ') || '—'}</td><td>{r.ms}</td></tr>)}</tbody>
          </table>
        </Card>
      ) : null}
      {progress.scores ? (
        <Card title="Scores" testId="comparison-runner-scores">
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>arm</th><th>micro TA</th><th>macro TA</th><th>hold</th><th>purity</th><th>gate</th></tr></thead>
            <tbody>{Object.entries(progress.scores).map(([arm, s]) => {
              const f = (k: string) => { const v = s[k]; return v && typeof v.value === 'number' ? v.value.toFixed(3) + (v.num !== undefined && v.den ? ` (${v.num}/${v.den})` : '') : '—'; };
              const v = progress.verdicts?.[arm];
              return <tr key={arm}><td>{arm}</td><td>{f('micro_ta')}</td><td>{f('macro_ta')}</td><td>{f('hold_rate')}</td><td>{f('routing_purity')}</td><td>{v ? <Chip tone={v.status === 'PASS' ? 'ok' : v.status === 'FAIL' ? 'danger' : 'warn'} title={v.reason}>{v.status}</Chip> : '—'}</td></tr>;
            })}</tbody>
          </table>
          {progress.comparisons?.length ? (
            <table className="ui-table" style={{ width: '100%', marginTop: 8 }}>
              <thead><tr><th>pair</th><th>what differs</th><th>Δ macro</th><th>fixed / broken</th><th>p</th></tr></thead>
              <tbody>{progress.comparisons.map((c) => <tr key={`${c.a}→${c.b}`}><td>{c.a} → {c.b}</td><td>{c.confounded ? <Chip tone="warn">confounded: {c.confounds.join(', ')}</Chip> : (c.confounds.join(', ') || 'nothing')}</td><td>{c.delta_macro !== undefined ? c.delta_macro.toFixed(3) : (c.error ?? '—')}</td><td>{c.fixed !== undefined ? `${c.fixed} / ${c.broken}` : '—'}</td><td>{c.p_value !== undefined ? c.p_value.toFixed(3) : '—'}</td></tr>)}</tbody>
            </table>
          ) : null}
          {progress.refused?.length ? <Note>Capture refused: {progress.refused.join(' · ')} — the verdicts stand; the traces were not exported.</Note> : null}
        </Card>
      ) : null}
    </Section>
  );
}
