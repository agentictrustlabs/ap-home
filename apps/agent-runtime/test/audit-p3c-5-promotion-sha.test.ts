// Negative twins for audit 2026-12-02 P3c-5: a promotion checked the head named in the ask, then asked the forge to merge
// with no expected sha — a push in between was merged under the earlier authorization; and an unreadable check-runs answer
// read as "no checks", which passed.
import { describe, it, expect } from 'vitest';
import { mergePullRequest } from '../src/connectors/github.js';

const AUTH = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const INTENT = '0x' + 'c'.repeat(64);
const io = (head: string, checksOk = true) => {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const api = {
    call: async (method: string, path: string, body?: Record<string, unknown>) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      if (path.endsWith('/pulls/7')) return { ok: true, status: 200, data: { number: 7, title: 't', state: 'open', merged: false, mergeable: true, html_url: 'u', head: { ref: 'b', sha: head }, body: `work\n---\nap:intent=${INTENT} ap:run=r1` } };
      if (path.includes('/check-runs')) return checksOk ? { ok: true, status: 200, data: { check_runs: [] } } : { ok: false, status: 500, data: {} };
      if (path.endsWith('/reviews')) return { ok: true, status: 200, data: [] };
      if (path.endsWith('/merge')) return { ok: true, status: 200, data: { merged: true, sha: 'm'.repeat(40) } };
      return { ok: false, status: 404, data: {} };
    },
  };
  return { io: { api, repo: { owner: 'o', name: 'r' } } as never, calls };
};

describe('a promotion merges exactly the authorized commit (audit P3c-5)', () => {
  it('a head that moved after authorization is refused before the merge request', async () => {
    const { io: f, calls } = io(OTHER);
    await expect(mergePullRequest(f, 7, INTENT, { requireChecks: true, expectedHeadSha: AUTH })).rejects.toThrow(/not the authorized/);
    expect(calls.some((c) => c.path.endsWith('/merge'))).toBe(false);
  });
  it('the merge request names the authorized sha, so the forge refuses a later push', async () => {
    const { io: f, calls } = io(AUTH);
    await mergePullRequest(f, 7, INTENT, { requireChecks: true, expectedHeadSha: AUTH });
    const merge = calls.find((c) => c.path.endsWith('/merge'));
    expect(merge?.body?.sha).toBe(AUTH);
  });
  it('checks that cannot be read refuse the promotion', async () => {
    const { io: f } = io(AUTH, false);
    await expect(mergePullRequest(f, 7, INTENT, { requireChecks: true, expectedHeadSha: AUTH })).rejects.toThrow(/could not be read/);
  });
});
