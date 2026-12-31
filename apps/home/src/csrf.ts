// The runtime verifies the origin and signature. Its one-hour cookie only caches the token.
const CSRF_COOKIE = 'agentic-csrf';
const REUSE_MS = 59 * 60 * 1000;
type Token = { value: string; until: number; at: number };
let cached: Token | null = null;
let rejected: string | null = null;

function issuedAt(value: string): number | null {
  try {
    const head = value.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/');
    const { origin, ts } = JSON.parse(atob(head));
    return origin === window.location.origin && Number.isSafeInteger(ts) && ts > 0 ? ts * 1000 : null;
  } catch {
    return null;
  }
}

function current(): Token | null {
  const now = Date.now();
  // A cookie is trusted only after this page has had one token from the runtime itself. A Home can be rebuilt at the
  // same address with another signing key (an estate torn down and built again): the browser then still holds the
  // old Home's cookie for up to an hour, it looks well formed, and every request made with it is refused. So the
  // first use on a page asks the runtime, and a cookie is reused only when it is that token or a later one.
  if (!cached) return null;
  // Host and domain cookies with the same name can both be present, in either order.
  for (const part of document.cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== CSRF_COOKIE) continue;
    let value: string;
    try { value = decodeURIComponent(rest.join('=')); } catch { continue; }
    if (value === rejected) continue;
    if (cached.value === value) {
      if (cached.until > now) return cached;
      continue;
    }
    // Another tab of this Home asked after this page did: the runtime checks the header against the cookie, so
    // that later token is the one to send.
    const at = issuedAt(value);
    if (at !== null && at > cached.at && at <= now && at + REUSE_MS > now) return { value, until: at + REUSE_MS, at };
  }
  return cached.until > now ? cached : null;
}

export function invalidateCsrfCache(): void {
  cached = null;
}

export function resetCsrf(): void {
  rejected = current()?.value ?? cached?.value ?? null;
  cached = null;
  try { document.cookie = `${CSRF_COOKIE}=; max-age=0; path=/`; } catch { /* storage unavailable */ }
}

export async function ensureCsrfToken(): Promise<string> {
  cached = current();
  if (cached) return cached.value;
  const res = await fetch('/a2a/auth/csrf', { method: 'GET', credentials: 'include', cache: 'no-store' });
  if (!res.ok) throw new Error(`csrf token fetch failed: HTTP ${res.status}`);
  const { token } = await res.json();
  if (typeof token !== 'string' || issuedAt(token) === null) throw new Error('Invalid CSRF token for this origin.');
  // A freshly minted token has its full lifetime even when the device clock differs from the server.
  if (rejected === token) rejected = null;
  cached = { value: token, until: Date.now() + REUSE_MS, at: issuedAt(token)! };
  return token;
}

export function csrfHeaders(): Record<string, string> {
  const token = current();
  if (!token) throw new Error('csrfHeaders: no token for this origin — call ensureCsrfToken() first.');
  return { 'X-CSRF-Token': token.value };
}
