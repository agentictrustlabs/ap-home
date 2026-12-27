// Ring 0 spec 466 L37. WHOSE KEY IT IS never changes while the key exists: the public half of a key id, and the address
// derived for one person's sign-in. Every signature asked for it first, so every signature was two trips to the key
// service, and the service counts both against one budget.
//
// This remembers those two answers, and nothing else, per isolate for a few minutes. It cannot make a signature or
// stand in for one: the signer still recovers the key that signed and refuses any other than the one named here, so an
// answer that has gone stale ends in a refusal. A failed answer is never kept. The token is part of the key, so one
// caller's answer is never another's.
const KEEP_MS = 10 * 60_000;
const MOST = 500;
const PUBLIC_KEY = /\/v1\/keys\/[^/]+\/public-key$/;
const RESOLVE = /\/v1\/derived-signers\/resolve$/;
const kept = new Map<string, { until: number; body: string }>();

async function nameOf(url: string, init: RequestInit | undefined): Promise<string | null> {
  const { pathname } = new URL(url);
  const method = init?.method ?? 'GET';
  if (!(method === 'GET' ? PUBLIC_KEY : method === 'POST' ? RESOLVE : null)?.test(pathname)) return null;
  const headers = new Headers(init?.headers);
  const body = init?.body == null ? '' : typeof init.body === 'string' ? init.body : init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
  if (body === null) return null;
  const said = JSON.stringify([method, url, headers.get('authorization'), headers.get('x-akcs-tenant-id'), body]);
  // Held as a digest: the token and the person's subject are not kept in memory under this map.
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(said))).toString('hex');
}

/** The key service's fetch, asking once whose key a key is. Only finished answers are shared between requests. */
export function identityOnce(ask: typeof fetch = (input, init) => globalThis.fetch(input, init), now: () => number = Date.now): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const name = typeof input === 'string' || input instanceof URL ? await nameOf(String(input), init) : null;
    if (name === null) return ask(input, init);
    const have = kept.get(name);
    if (have && have.until > now()) return new Response(have.body, { headers: { 'content-type': 'application/json' } });
    const res = await ask(input, init);
    if (res.status !== 200) return res;
    const body = await res.text();
    try { JSON.parse(body); } catch { return new Response(body, { status: res.status, headers: res.headers }); }
    if (kept.size >= MOST) kept.delete(kept.keys().next().value!);
    kept.set(name, { until: now() + KEEP_MS, body });
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
