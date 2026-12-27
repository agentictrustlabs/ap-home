// AN EARLIER ASK THAT MAY ALREADY HAVE ACTED (`apps/agent-runtime/src/run-turn.ts`): the Ask is refused over it and shows it
// with Continue and Cancel, and it stands where everything else that waits for her stands (Today, the bell).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ask } from './ask';
import { assembleToday, UNSETTLED_DETAIL } from './today';
import { assembleWaiting, WAITING_LABEL } from './waiting-on-me';
import { assembleAttention } from './attention';
import { UnsettledRuns } from '../components/portal/runs/UnsettledRuns';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}) }));

const NOW = Date.UTC(2026, 11, 27, 12);
const ME = `0x${'a1'.repeat(20)}`, ORG = `0x${'b2'.repeat(20)}`;
const dead = { runRef: 'r1', message: 'pay Nathan 5 dollars', awaiting: null, updatedAt: NOW - 600_000, state: 'recovering', effectUncertain: true };
const base = { now: NOW, bundles: [], artifacts: [], triggers: [], vocabulary: [] };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe('an unsettled run', () => {
  it('is hers to decide on Today and in the inbox, marked to be continued or canceled', () => {
    const t = assembleToday({ ...base, parked: [dead] as never });
    expect(t.active).toEqual([]);
    expect(t.decisions).toMatchObject([{ runRef: 'r1', title: 'pay Nathan 5 dollars', detail: UNSETTLED_DETAIL, unsettled: true, state: { state: 'recovering', effectUncertain: true } }]);
    expect(assembleAttention({ ...base, parked: [dead] as never, cases: [], me: ME, dms: [] }).decision).toMatchObject([{ runRef: 'r1', unsettled: true }]);
  });
  it('is on the bell, in words; one that waits for her to say keeps its question', () => {
    const asks = { ...dead, runRef: 'r2', state: 'awaiting-input', awaiting: { kind: 'effect-uncertain', prompt: 'Did the payment go through?', stepRef: 's0' } };
    const w = assembleWaiting({ now: NOW, bundles: [], invitations: [], parked: [dead, asks] as never });
    expect(w.map((x) => [x.kind, x.detail])).toEqual([['unsettled', UNSETTLED_DETAIL], ['unsettled', 'Did the payment go through?']]);
    expect(WAITING_LABEL.unsettled).toBe('Continue or cancel');
  });
  it('is not hers to settle while it is simply still running', () => {
    const w = assembleWaiting({ now: NOW, bundles: [], invitations: [], parked: [{ ...dead, state: 'running' }] as never });
    expect(w).toEqual([]);
  });
  it("of an organization she stewards leads to that organization's Today, and is listed once there", () => {
    const bundle = { org: ORG, orgName: 'missio.org', allocations: [], taken: [], entries: [], decisions: [], myRequests: [], endeavors: [], unsettled: [dead] };
    expect(assembleWaiting({ now: NOW, bundles: [bundle] as never, invitations: [], parked: [] })).toMatchObject([{ kind: 'unsettled', href: `/org/${ORG}/overview`, detail: `missio.org · ${UNSETTLED_DETAIL}` }]);
    expect(assembleToday({ ...base, bundles: [bundle] as never, parked: [dead] as never }).decisions).toHaveLength(1);
  });
});

describe('the Ask refused over one', () => {
  const unsettled = [{ runRef: 'r1', message: 'pay Nathan 5 dollars', updatedAt: NOW, inFlight: true as const }];
  it('carries it on the reply', async () => {
    globalThis.fetch = (async (u: RequestInfo | URL) => (String(u).includes('/harness/ask')
      ? new Response(JSON.stringify({ ok: false, error: 'Nothing was done.', runRef: 'r9', unsettled }), { status: 409 })
      : new Response(JSON.stringify({ token: 't' }), { status: 200 }))) as typeof fetch;
    const out = await ask({ token: 's' }, { message: 'pay Nathan 5 dollars', addressee: ME as never, runRef: 'r9', presented: null, supplied: [] });
    expect(out.reply).toMatchObject({ kind: 'refused', error: 'Nothing was done.', unsettled });
  });
  it('shows what she asked, with Continue and Cancel', () => {
    const html = renderToStaticMarkup(createElement(UnsettledRuns, { runs: unsettled, token: 's', addressee: ME as never, onContinue: () => undefined }));
    expect(html).toContain('pay Nathan 5 dollars');
    expect(html).toContain('Still running, or stopped part way.');
    expect(html).toMatch(/data-testid="run-continue"[^>]*>Continue</);
    expect(html).toMatch(/data-testid="run-cancel"[^>]*>(<[^>]*>)*Cancel</);
  });
});
