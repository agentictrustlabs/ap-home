// NO GATEWAY KEY IN A RESPONSE (Paul Martel's security pass, 2026-11-20).
//
// RPC_URL carries the server's chain-gateway key as `?k=<key>`. viem puts the whole URL in its error messages (an HTTP
// 429 from the gateway, a timeout), and many routes answer `detail: e.message` — so a visitor who caused one could read
// the server's key. About a hundred call sites build a transport from RPC_URL, some inside packages, so the guard is
// at the one place every answer passes: the response. Every JSON or plain-text response is scanned for the key (and the
// whole URL) and they are replaced with "[redacted]". Streams (event-stream and anything else) are left alone.
// The key itself should be rotated once this is live, since it may already have been shown.

/** The strings that must never leave the Worker: each RPC URL in env that carries a `k` key, and that key. */
export function gatewaySecrets(env: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!/RPC_URL/.test(name) || /BROWSER/.test(name) || typeof value !== 'string' || !value) continue;
    try {
      const u = new URL(value.trim());
      const k = u.searchParams.get('k');
      if (k && k.length >= 12) {
        out.add(k);
        out.add(encodeURIComponent(k));
        out.add(value.trim());
      }
    } catch { /* not a URL: nothing to protect */ }
  }
  // Longest first, so the whole URL is replaced before the key inside it.
  return [...out].sort((a, b) => b.length - a.length);
}

export function scrubText(text: string, secrets: readonly string[]): string {
  let t = text;
  for (const s of secrets) if (t.includes(s)) t = t.split(s).join('[redacted]');
  return t;
}

/** The same response, with any secret replaced — or the original when there is nothing to scrub. */
export async function scrubResponse(res: Response, secrets: readonly string[]): Promise<Response> {
  if (secrets.length === 0 || !res.body) return res;
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!(ct.includes('json') || ct.startsWith('text/plain'))) return res;
  const text = await res.text();
  const clean = scrubText(text, secrets);
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  return new Response(clean, { status: res.status, statusText: res.statusText, headers });
}
