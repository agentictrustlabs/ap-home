/**
 * THE COOKIE THAT MADE EVERY ASK FAIL.
 *
 * `agentic-csrf` is shared across `faithnet.me` and `www.faithnet.me` — cookies ignore the host prefix —
 * and a host-scoped cookie can sit beside a domain-scoped one under the SAME name. Reading only the first
 * pinned whichever came out on top, so a token minted for the apex was sent from www and rejected as
 * `csrf invalid` on every request, permanently: re-minting wrote the other cookie and changed nothing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const ORIGIN = 'https://www.faithnet.me';
const APEX = 'https://faithnet.me';
const tokenFor = (origin: string, ts = Math.floor(Date.now() / 1000)): string => {
  const head = Buffer.from(JSON.stringify({ origin, ts })).toString('base64url');
  return `${head}.${Buffer.from('sig').toString('base64url')}`;
};

async function loadCsrf(cookie: string, origin = ORIGIN) {
  vi.resetModules();
  vi.stubGlobal('document', { cookie });
  vi.stubGlobal('window', { location: { origin } });
  vi.stubGlobal('atob', (b64: string) => Buffer.from(b64, 'base64').toString('binary'));
  return import('./csrf.js');
}

describe('csrfHeaders picks the token for THIS origin', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('finds the right token even when a wrong-origin cookie is listed FIRST', async () => {
    const mine = tokenFor(ORIGIN);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ token: mine }) })));
    const { ensureCsrfToken, csrfHeaders } = await loadCsrf(`agentic-csrf=${tokenFor(APEX)}; agentic-csrf=${mine}`);
    await ensureCsrfToken();
    expect(csrfHeaders()['X-CSRF-Token']).toBe(mine);
  });

  it('REFUSES to send a token stamped for another origin — a certain rejection is not a last resort', async () => {
    const { csrfHeaders } = await loadCsrf(`agentic-csrf=${tokenFor(APEX)}`);
    // Throwing sends the caller to ensureCsrfToken() and a fresh mint; sending it anyway turned a
    // recoverable state into a permanent `csrf invalid`.
    expect(() => csrfHeaders()).toThrow(/this origin/);
  });

  it('reads a URL-encoded cookie value', async () => {
    const first = tokenFor(ORIGIN, Math.floor(Date.now() / 1000) - 5), later = tokenFor(ORIGIN);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ token: first }) })));
    const { ensureCsrfToken, csrfHeaders } = await loadCsrf('');
    await ensureCsrfToken();
    // Another tab asked after this page did: its token is in the cookie now, and it is the one to send.
    (document as { cookie: string }).cookie = `agentic-csrf=${encodeURIComponent(later)}`;
    expect(csrfHeaders()['X-CSRF-Token']).toBe(later);
  });

  it('ensureCsrfToken mints when no cookie is for this origin, and uses it', async () => {
    const minted = tokenFor(ORIGIN);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ token: minted }) })));
    const { ensureCsrfToken, csrfHeaders } = await loadCsrf(`agentic-csrf=${tokenFor(APEX)}`);
    expect(await ensureCsrfToken()).toBe(minted);
    expect(csrfHeaders()['X-CSRF-Token'], 'the freshly minted token is used even though the stale cookie remains').toBe(minted);
  });

  it('refreshes a rejected same-origin token even when the domain cookie survives deletion', async () => {
    const stale = tokenFor(ORIGIN);
    const fresh = stale + 'new';
    const csrf = await loadCsrf(`agentic-csrf=${stale}`);
    Object.defineProperty(document, 'cookie', { get: () => `agentic-csrf=${stale}`, set: () => {} });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ token: fresh })));
    await csrf.ensureCsrfToken();
    csrf.resetCsrf();
    expect(await csrf.ensureCsrfToken()).toBe(fresh);
    expect(csrf.csrfHeaders()['X-CSRF-Token']).toBe(fresh);
  });
});

it('renews before signing when the cached cookie has expired', async () => {
  const now = Date.now();
  const old = tokenFor(ORIGIN);
  const fresh = tokenFor(ORIGIN, Math.floor(now / 1000) + 3601);
  const csrf = await loadCsrf(`agentic-csrf=${old}`);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ token: old })));
    expect(await csrf.ensureCsrfToken()).toBe(old);
    clock.mockReturnValue(now + 3601_000);
    document.cookie = '';
    const fetcher = vi.fn(async () => Response.json({ token: fresh }));
    vi.stubGlobal('fetch', fetcher);
    expect(() => csrf.csrfHeaders()).toThrow(/this origin/);
    expect(await csrf.ensureCsrfToken()).toBe(fresh);
    expect(csrf.csrfHeaders()['X-CSRF-Token']).toBe(fresh);
    expect(fetcher).toHaveBeenCalledOnce();
  } finally { clock.mockRestore(); }
});

it('skips a stale same-origin cookie ahead of a fresh one', async () => {
  const fresh = tokenFor(ORIGIN);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ token: fresh }) })));
  const { ensureCsrfToken, csrfHeaders } = await loadCsrf(`agentic-csrf=${tokenFor(ORIGIN, 1)}; agentic-csrf=${fresh}`);
  await ensureCsrfToken();
  expect(csrfHeaders()['X-CSRF-Token']).toBe(fresh);
});

// A HOME BUILT AGAIN AT THE SAME ADDRESS. An estate torn down and rebuilt signs its tokens with another key. The
// browser still holds the old Home's cookie for up to an hour: it is for this origin and recent, so it looks right,
// and every request sent with it was refused as `csrf invalid` (the first sign-in on the new Home failed).
it('never sends a cookie this page has not had from the runtime: an earlier deployment may have left it', async () => {
  const left = tokenFor(ORIGIN), minted = tokenFor(ORIGIN) + '-new';
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ token: minted }) }));
  vi.stubGlobal('fetch', fetcher);
  const { ensureCsrfToken, csrfHeaders } = await loadCsrf(`agentic-csrf=${left}`);
  expect(() => csrfHeaders()).toThrow(/this origin/);
  expect(await ensureCsrfToken()).toBe(minted);
  expect(fetcher).toHaveBeenCalledOnce();
  // The old cookie is still listed (a domain cookie can survive): the minted token is used, and it is not asked for twice.
  expect(csrfHeaders()['X-CSRF-Token']).toBe(minted);
  expect(await ensureCsrfToken()).toBe(minted);
  expect(fetcher).toHaveBeenCalledOnce();
});
