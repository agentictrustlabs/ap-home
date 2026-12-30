// (audit H-16 / P3-6) the sponsored userOp relay and the InteractionsDO grant store are called WITH the Home session.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => undefined, resetCsrf: () => undefined, csrfHeaders: () => ({ 'X-CSRF-Token': 't' }) }));

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal('window', { location: { origin: 'https://home.test', hostname: 'home.test', host: 'home.test' } });
  vi.stubGlobal('document', { cookie: '' });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const SA = ('0x' + 'ab'.repeat(20)) as `0x${string}`;

function recordFetch() {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const f = vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(init?.body ?? '{}')); } catch { /* GET */ }
    calls.push({ url: u, body });
    if (u.includes('/auth/csrf') || u.endsWith('/csrf')) return new Response(JSON.stringify({ token: 't' }), { status: 200 });
    if (u.includes('/vault-key/is-bound')) return Response.json({ bound: true, allowedResources: ['vault:*'] });
    if (u.includes('/status')) return new Response(JSON.stringify({ deliveryGranted: false }), { status: 200 });
    if (u.includes('build-call-userop')) return new Response(JSON.stringify({ ok: true, userOpHash: '0x' + '11'.repeat(32), userOp: { nonce: '0x1' } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, transactionHash: '0x' + '22'.repeat(32) }), { status: 200 });
  });
  vi.stubGlobal('fetch', f);
  return calls;
}

describe('the Home session rides sponsored and grant-store calls (audit H-16, P3-6)', () => {
  it('executeCalls sends the session on build-call-userop and submit-call-userop', async () => {
    store.set('agenticprimitives:demo-sso:session', JSON.stringify({ token: 'home.jwt.token', via: 'passkey' }));
    const calls = recordFetch();
    const { executeCalls } = await import('../connect-client');
    const r = await executeCalls(SA, async () => ('0x' + '33'.repeat(65)) as `0x${string}`, [{ to: SA, value: 0n, data: '0x' }]);
    expect(r.ok).toBe(true);
    const build = calls.find((c) => c.url.endsWith('/a2a/account/build-call-userop'));
    const submit = calls.find((c) => c.url.endsWith('/a2a/account/submit-call-userop'));
    expect(build?.body.session).toBe('home.jwt.token');
    expect(submit?.body.session).toBe('home.jwt.token');
  });

  it.each(['background', 'caller'] as const)('requests one delivery grant when delivery belongs to %s', async mode => {
    vi.stubEnv('NEXT_PUBLIC_DELIVERY_SERVICE_SA', '0x' + 'cd'.repeat(20));
    vi.resetModules();
    const issue = vi.fn(async () => ({ stub: true }));
    vi.doMock('../lib/delegation', async (orig) => ({
      ...(await orig<Record<string, unknown>>()), issueInboxDeliveryDelegation: issue, toWire: (d: unknown) => d,
    }));
    try {
      const calls = recordFetch();
      const mod = await import('../home/onboarding');
      const auth = { token: 'home.jwt.token' };
      const result = mode === 'caller'
        ? await mod.activateVaultIfNeeded(SA, 'google', auth, 'caller')
        : await mod.activateVaultIfNeeded(SA, 'google', auth);
      expect(result).toMatchObject({ ok: true, skipped: true });
      if (mode === 'caller') {
        expect(calls.some(c => c.url.endsWith('/status'))).toBe(false);
        expect((await mod.activateInboxDeliveryIfNeeded(SA, 'google', auth)).ok).toBe(true);
      }
      await vi.waitFor(() => expect(calls.filter(c => c.url.endsWith('/grant.delivery.put'))).toHaveLength(1));
      expect(issue).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('../lib/delegation');
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('the inbox-delivery grant store sends the session it was given', async () => {
    vi.stubEnv('NEXT_PUBLIC_DELIVERY_SERVICE_SA', '0x' + 'cd'.repeat(20));
    vi.resetModules();
    vi.doMock('../lib/delegation', async (orig) => ({
      ...(await orig<Record<string, unknown>>()),
      issueInboxDeliveryDelegation: async () => ({ stub: true }),
      toWire: (d: unknown) => d,
    }));
    const calls = recordFetch();
    const mod = await import('../home/onboarding');
    const r = await mod.activateInboxDeliveryIfNeeded(SA, 'google', { token: 'home.jwt.token' }, true);
    const put = calls.find((c) => c.url.endsWith('/grant.delivery.put'));
    expect(put, JSON.stringify({ r, urls: calls.map((c) => c.url) })).toBeTruthy();
    expect(put?.body.session).toBe('home.jwt.token');
    vi.doUnmock('../lib/delegation');
  });
});

describe('one submission per bridged name payment', () => {
  it.each(['gateway', 'disconnect', 'csrf'])('does not resubmit or sign again after %s', async failure => {
    const { executeCalls } = await import('../connect-client');
    const sign = vi.fn(async () => ('0x' + '33'.repeat(65)) as `0x${string}`);
    const send = vi.fn(async (url: string) => {
      if (url.endsWith('/build-call-userop')) return Response.json({ ok: true, userOpHash: '0x' + '11'.repeat(32), userOp: { nonce: '0x1' } });
      if (failure === 'disconnect') throw new Error('connection lost');
      if (failure === 'csrf') return Response.json({ error: 'csrf invalid' }, { status: 403 });
      return Response.json({ error: 'gateway' }, { status: 502 });
    });
    vi.stubGlobal('fetch', send);
    const r = await executeCalls(SA, sign, [{ to: SA, value: 0n, data: '0x' }], { singleSubmission: true });
    expect(r.ok).toBe(false);
    if (failure !== 'csrf') expect(r).toMatchObject({ uncertain: true });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/a2a/account/build-call-userop', '/a2a/account/submit-call-userop']);
  });
});
