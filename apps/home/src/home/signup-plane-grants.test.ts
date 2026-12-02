// HOME-integration review item 2 (Home half): the passkey / wallet sign-up folded its interactions and delivery wires into
// the deploy and then posted them with NO session; the runtime's store gate (audit P3-6) refuses that, so every new
// passkey / wallet home was born without its planes and the next load cost a second prompt. The wires now wait in this
// browser and are stored with the account's first session, before the refresh looks.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 't', csrfHeaders: () => ({}), invalidateCsrfCache: () => {} }));
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } });
const { flushPendingPlaneGrants } = await import('./onboarding');
const SA = '0x1111111111111111111111111111111111111111';

beforeEach(() => { mem.clear(); });

describe('a sign-up\'s plane wires are stored with its first session (HOME-integration item 2)', () => {
  it('each held wire is posted with the session and then forgotten', async () => {
    mem.set(`ap-pending-plane-grants:${SA}`, JSON.stringify({ grant: { delegation: { d: 1 } }, 'grant.delivery.put': { delegation: { d: 2 } } }));
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ ok: true })); }) as unknown as typeof fetch;
    expect(await flushPendingPlaneGrants(SA, 'tok', f)).toEqual({ stored: ['grant', 'grant.delivery.put'], failed: [] });
    expect(calls.map((c) => [c.url, c.body.session])).toEqual([[`/a2a/interactions/${SA}/grant`, 'tok'], [`/a2a/interactions/${SA}/grant.delivery.put`, 'tok']]);
    expect(mem.size).toBe(0);
  });
  it('a refused wire stays for the next load; with nothing held or no session nothing is posted', async () => {
    mem.set(`ap-pending-plane-grants:${SA}`, JSON.stringify({ grant: { delegation: { d: 1 } } }));
    const refuse = (async () => new Response(JSON.stringify({ error: 'no' }), { status: 403 })) as unknown as typeof fetch;
    expect((await flushPendingPlaneGrants(SA, 'tok', refuse)).failed).toEqual(['grant']);
    expect(mem.has(`ap-pending-plane-grants:${SA}`)).toBe(true);
    const never = vi.fn();
    expect(await flushPendingPlaneGrants(SA, '', never as never)).toEqual({ stored: [], failed: [] });
    mem.clear();
    expect(await flushPendingPlaneGrants(SA, 'tok', never as never)).toEqual({ stored: [], failed: [] });
    expect(never).not.toHaveBeenCalled();
  });
});
