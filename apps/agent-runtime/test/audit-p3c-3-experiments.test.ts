// Negative twins for audit 2026-12-02 P3c-3: the experiment object was named by the plan id alone across the estate, so a
// steward of one agent could read or cancel another agent's comparison by knowing its plan id.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { ExperimentDO } from '../src/experiment-do.js';
import { experimentObjectName } from '../src/index.js';

const MARKER = 'marker-for-tests-0123456789abcdef';
const A = '0x' + 'a'.repeat(40); const B = '0x' + 'b'.repeat(40);
const make = () => {
  const store = new Map<string, unknown>();
  store.set('job', { type: 'ap.lab-experiment-job.v1', planId: 'p1', addressee: A });
  store.set('status', 'running');
  const storage = { async get(k: string | string[]) { return Array.isArray(k) ? new Map(k.map((x) => [x, store.get(x)])) : store.get(k); }, async put(k: string | Record<string, unknown>, v?: unknown) { if (typeof k === 'string') store.set(k, v); else for (const [kk, vv] of Object.entries(k)) store.set(kk, vv); }, async delete() { return true; }, async deleteAlarm() {}, async setAlarm() {} };
  const dobj = new ExperimentDO({ storage } as never, { A2A_INTERNAL_MARKER: MARKER } as never);
  const op = (body: Record<string, unknown>) => dobj.fetch(new Request('https://experiment-do/', { method: 'POST', headers: { 'x-ap-internal': MARKER, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return { store, op };
};

describe('an experiment is its own agent\'s (audit P3c-3)', () => {
  it('the object is named per agent and plan', () => {
    expect(experimentObjectName(A, 'p1')).not.toBe(experimentObjectName(B, 'p1'));
  });
  it('another agent\'s steward cannot cancel or read it; the agent\'s own can', async () => {
    const { store, op } = make();
    expect((await op({ op: 'cancel', addressee: B })).status).toBe(403);
    expect(store.get('status')).toBe('running');
    expect((await op({ op: 'record', addressee: B })).status).toBe(403);
    expect((await op({ op: 'status' })).status).toBe(400);
    expect((await op({ op: 'cancel', addressee: A })).status).toBe(200);
  });
});
