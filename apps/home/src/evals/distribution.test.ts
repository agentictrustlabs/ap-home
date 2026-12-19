// The release catalog and display-only reports can be served to an anonymous browser.
import { readFileSync, readdirSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { casesOf, replaySetDigest, validateReplaySet, type SelectionCriterionV1 } from '@agenticprimitives/evaluation';
import { GET as getManifest } from '../../app/connect/eval-sets/route';
import { GET as getSet } from '../../app/connect/eval-sets/[id]/route';
import { ActLaboratory } from '../components/portal/ActLaboratory';
import { EvalsDashboard } from '../components/portal/EvalsDashboard';
import { TechniqueLedger } from '../components/portal/TechniqueLedger';
import { SkillAssessmentLab } from '../components/portal/SkillAssessmentLab';
import { EVAL_SETS } from './sets';
import manifest from './sets/manifest.json';
import lab from './act-laboratory.json';
import report from './skill-assessment.json';
import ledger from './technique-ledger.json';
import dashboard from './dashboard.json';

const fetchSet = (id: string) => getSet(new Request('https://home.test/connect/eval-sets/' + id), { params: Promise.resolve({ id }) });

describe('public evaluation catalog', () => {
  it('exposes exactly the approved Home sets and one synthetic default', async () => {
    expect(await getManifest().json()).toEqual(manifest);
    const ids = manifest.sets.map((set) => set.id);
    expect(Object.keys(EVAL_SETS)).toEqual(ids);
    expect(ids).toHaveLength(28);
    expect(manifest.sets.every((set) => set.domain === 'agentic-trust')).toBe(true);
    expect(ids.every((id) => id === 'example-home-reads' || /^agentic-trust-home-(acts|situations)-/.test(id))).toBe(true);
    expect(manifest.sets.filter((s) => s.recommended).map((s) => s.id)).toEqual(['example-home-reads']);
    const dir = new URL('./sets/', import.meta.url);
    expect(readdirSync(dir).sort()).toEqual(['index.ts', 'manifest.json', ...ids.map((id) => id + '.json')].sort());
    for (const id of ['unpublished-example', 'agentic-trust-home-acts-1', 'agentic-trust-home-acts-4-ux', 'constructor']) {
      expect((await fetchSet(id)).status).toBe(404);
    }
  });

  it('validates replay and criterion agreement and keeps captured history out of the public endpoint', async () => {
    for (const row of manifest.sets) {
      const response = await fetchSet(row.id);
      expect(response.status, row.id).toBe(200);
      const data = await response.json() as { id: string; replay: unknown; gold: SelectionCriterionV1; fixtures?: unknown };
      expect(data.id).toEqual(row.id);
      expect(data.fixtures).toEqual(row.fixtures ? { 'no-history': {} } : undefined);
      const checked = validateReplaySet(data.replay);
      if (!checked.ok) throw new Error(checked.errors.join(', '));
      expect(checked.set.intents.every((i) => i.provenance === (row.recommended ? 'synthetic' : 'authored'))).toBe(true);
      expect(await replaySetDigest(checked.set), row.id).toBe(data.gold.replaySetDigest);
      expect(casesOf(checked.set, data.gold, 'all').cases).toHaveLength(row.cases);
      expect(casesOf(checked.set, data.gold, 'held-out').cases.length).toBeGreaterThan(0);
      const raw = readFileSync(new URL('./sets/' + row.id + '.json', import.meta.url), 'utf8');
      expect(raw).not.toMatch(/0x[0-9a-f]{40}|https?:\/\/|[\w.-]+@[\w.-]+\.[a-z]+|"transcript"\s*:/i);
    }
  });

  it('reports no actual deployment measurements or messages in this build', () => {
    expect(dashboard.eval).toBeNull();
    expect(dashboard.nightly.nights).toEqual([]);
    expect(lab.sets.every((s) => !s.latest && !s.history.length && s.cases.every((c) => !Object.keys(c.verdicts).length))).toBe(true);
    expect(report.synthetic && ledger.synthetic).toBe(true);
    expect(ledger.rows.every((r) => !r.comparisons.length)).toBe(true);
    expect(JSON.stringify([report, ledger, lab, dashboard])).not.toMatch(/0x[0-9a-f]{40}|[\w.-]+@[\w.-]+\.[a-z]+|"transcript"\s*:/i);
    const render = (view: () => React.ReactElement) => renderToStaticMarkup(createElement(view));
    expect(render(SkillAssessmentLab)).toContain('Illustrative report.');
    expect(render(TechniqueLedger)).toContain('Example comparison plans.');
    expect(render(ActLaboratory)).toContain('no historical results');
    expect(render(EvalsDashboard)).toContain('No nightly results published');
  });
});
