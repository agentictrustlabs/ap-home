// REVIEW2 HOME-integration (quota): an organization, team or treasury a signed-in person deploys carries her Home
// session on both the build and the submit, so the runtime does not count it against the estate's sign-up quota.
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {}, resetCsrf: () => {} }));
const { deployAgent, executeCalls, googleSignHash } = await import('../connect-client');

afterEach(() => { vi.unstubAllGlobals(); });

describe('a child deploy is made under the person\'s session (REVIEW2 HOME-integration quota)', () => {
  it('build and submit both carry the session; without one (sign-up) neither does', async () => {
    for (const session of ['home-session-token', undefined]) {
      const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        bodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return url.endsWith('/submit')
          ? new Response(JSON.stringify({ ok: true, deployedAddress: '0x' + '4'.repeat(40) }))
          : new Response(JSON.stringify({ ok: true, userOpHash: '0x' + '1'.repeat(64), userOp: { sender: '0x' + '4'.repeat(40) } }));
      }));
      const r = await deployAgent({ initMethod: 'eoa', owner: '0x' + '2'.repeat(40), salt: '7' }, async () => '0xsig', session);
      expect(r.ok).toBe(true);
      expect(bodies.map((b) => b.url)).toEqual(['/a2a/session/deploy', '/a2a/session/deploy/submit']);
      for (const b of bodies) expect(b.body.session).toBe(session);
    }
  });
});

it('refreshes CSRF at build and submit while signing the operation once', async () => {
  const agent = '0x1111111111111111111111111111111111111111';
  const requests = new Map<string, string[]>();
  const sign = vi.fn(async () => '0xab' as const);
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    const bodies = requests.get(path) ?? [];
    bodies.push(String(init.body));
    requests.set(path, bodies);
    if (bodies.length === 1) return Response.json({ error: 'csrf invalid' }, { status: 403 });
    return Response.json(path.includes('build') ? { ok: true, userOp: { sender: agent }, userOpHash: '0x01' } : { ok: true });
  }));
  expect((await executeCalls(agent, sign, [{ to: agent, value: 0n, data: '0x' }])).ok).toBe(true);
  expect(sign).toHaveBeenCalledTimes(1);
  expect(requests.size).toBe(2);
  for (const bodies of requests.values()) expect(bodies).toEqual([bodies[0], bodies[0]]);
});

it('surfaces a custody denial without retrying the signature', async () => {
  const fetcher = vi.fn(async () => Response.json({ error: 'sender_mismatch' }, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(googleSignHash('0x1111111111111111111111111111111111111111', 'session')('0x01')).rejects.toThrow('sender_mismatch');
  expect(fetcher).toHaveBeenCalledOnce();
});
