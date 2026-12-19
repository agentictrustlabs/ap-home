// P3c-3 still applies to archived jobs. Neither their owner nor another agent can reach
// storage from the public build. A legacy capture setting cannot turn the runner back on.
import { afterEach, describe, expect, it, vi } from 'vitest';
import app, { experimentObjectName, ExperimentDO } from '../src/index.js';

const marker = 'fixture-marker-for-disabled-experiments';
const owner = '0x' + 'a'.repeat(40);
const other = '0x' + 'b'.repeat(40);
const origin = 'https://home.example.test';
const endpoint = 'https://worker.example.test';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('the public build isolates archived experiment objects', () => {
  it('keeps per-agent object names for existing migrations', () => {
    expect(experimentObjectName(owner, 'p1')).not.toBe(experimentObjectName(other, 'p1'));
  });

  it('retains the internal marker check and refuses every operation without touching saved jobs', async () => {
    const storage = vi.fn(() => { throw new Error('archived storage accessed'); });
    const state = { get storage() { return storage(); } } as unknown as DurableObjectState;
    const object = new ExperimentDO(state, { A2A_INTERNAL_MARKER: marker });
    const call = (op: string, addressee: string, internal: boolean) => object.fetch(new Request('https://experiment.test/', {
      method: 'POST', headers: internal ? { 'x-ap-internal': marker } : {}, body: JSON.stringify({ op, addressee }),
    }));
    expect((await call('status', owner, false)).status).toBe(403);
    for (const op of ['start', 'cancel', 'record', 'status']) {
      for (const agent of [owner, other]) {
        const r = await call(op, agent, true);
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({ ok: false, error: 'experiments_unavailable' });
      }
    }
    const dispatch = vi.fn(() => { throw new Error('unexpected request'); });
    vi.stubGlobal('fetch', dispatch);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await object.alarm();
    expect(warning).toHaveBeenCalledOnce();
    expect(storage).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('advertises disabled comparisons and refuses submission, read, record and cancellation before dispatch', async () => {
    const dispatch = vi.fn(() => { throw new Error('unexpected request'); });
    vi.stubGlobal('fetch', dispatch);
    vi.stubEnv('CSRF_SECRET', 'ab'.repeat(32));
    const env = {
      CHAIN_ID: '84532', ALLOWED_ORIGINS: origin, CSRF_SECRET: 'ab'.repeat(32),
      EVAL_CAPTURE: 'on', EXPERIMENTS: { get: dispatch, idFromName: dispatch },
    } as unknown as Parameters<typeof app.fetch>[1];
    const call = (path: string, init?: RequestInit) => app.fetch(new Request(endpoint + path, init), env);
    const knobs = await call('/harness/comparison');
    expect(await knobs.json()).toMatchObject({ ok: true, evalCapture: 'off', experimentsAvailable: false });
    const csrf = await call('/auth/csrf', { headers: { origin } });
    const { token } = await csrf.json() as { token: string };
    const cookie = (csrf.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const post = { method: 'POST', headers: { origin, cookie, 'x-csrf-token': token, 'content-type': 'application/json' }, body: '{}' };
    for (const r of [
      await call('/harness/experiments', post),
      await call('/harness/experiments/p1'),
      await call('/harness/experiments/p1?record=1'),
      await call('/harness/experiments/p1/cancel', post),
    ]) {
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, error: 'experiments_unavailable' });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });
});
