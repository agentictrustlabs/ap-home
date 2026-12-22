// Spec 415 A5 — the Run tab's progress renders the experiment's state in the ONE state vocabulary (never the object's
// `running` as a state word), its counts by verdict, the newest runs by id, and — when done — each arm's numbers and
// the pairwise comparisons with their confounds; nothing in it is a case's words.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ComparisonRunner, ExperimentProgress } from './ComparisonRunner';
import type { ExperimentProgressV1 } from '../../home/experiments';

const running: ExperimentProgressV1 = { planId: 'demo-rooms', status: 'running', total: 20, done: 6, failed: 1, byOutcome: { tp: 3, tn: 1, miss: 1, failed: 1 }, startedAt: '2025-01-01T13:00:00Z', recent: [{ intentId: 'find-room', variant: 'control', repeat: 0, status: 'ok', outcome: 'tp', selected: ['skill:venue/room-capacity'], ms: 320 }] };

it('presents an explicit unavailable state with no submission or upload controls', () => {
  const html = renderToStaticMarkup(createElement(ComparisonRunner));
  expect(html).toContain('Experiment runner unavailable.');
  expect(html).toContain('href="/connect/eval-sets"');
  expect(html).not.toMatch(/<(?:input|button|form|select)\b/);
});

describe('ExperimentProgress', () => {
  it('renders a running experiment with its counts and newest runs, in the projected state vocabulary', () => {
    const html = renderToStaticMarkup(createElement(ExperimentProgress, { progress: running }));
    expect(html).toContain('data-testid="comparison-runner-progress"');
    expect(html).toContain('6 of 20');
    expect(html).toContain('find-room');
    expect(html).toContain('room-capacity');
    expect(html).toContain('data-state="running"');
    expect(html).not.toContain('data-state="working"');
  });
  it('renders the scores and the comparisons when done, naming a confound', () => {
    const done: ExperimentProgressV1 = { ...running, status: 'done', done: 20, finishedAt: '2025-01-01T13:40:00Z',
      scores: { control: { micro_ta: { value: 0.6, num: 6, den: 10 }, macro_ta: { value: 0.6 }, hold_rate: { value: 0.5, num: 2, den: 4 }, routing_purity: { value: 0.7 } }, treatment: { micro_ta: { value: 0.8, num: 8, den: 10 }, macro_ta: { value: 0.8 }, hold_rate: { value: 0.75, num: 3, den: 4 }, routing_purity: { value: 0.8 } } },
      verdicts: { control: { status: 'FAIL', reason: 'per-skill floor' }, treatment: { status: 'FAIL', reason: 'per-skill floor' } },
      comparisons: [{ a: 'control', b: 'treatment', confounds: ['judgeProvider', 'answerProvider'], confounded: true, delta_macro: 0.2, fixed: 3, broken: 1, p_value: 0.625 }], refused: ['capture.refused.roster.asker=20'] };
    const html = renderToStaticMarkup(createElement(ExperimentProgress, { progress: done }));
    expect(html).toContain('data-testid="comparison-runner-scores"');
    expect(html).toContain('0.800 (8/10)');
    expect(html).toContain('confounded: judgeProvider, answerProvider');
    expect(html).toContain('3 / 1');
    expect(html).toContain('capture.refused.roster.asker=20');
    expect(html).toMatch(/data-state="completed"/);
  });
});
