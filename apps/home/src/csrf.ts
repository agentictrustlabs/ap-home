// The runtime verifies the origin and signature. Its one-hour cookie only caches the token.
const CSRF_COOKIE = 'agentic-csrf';
const REUSE_MS = 59 * 60 * 1000;
type Token = { value: string; until: number };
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
  // Host and domain cookies with the same name can both be present, in either order.
  for (const part of document.cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== CSRF_COOKIE) continue;
    let value: string;
    try { value = decodeURIComponent(rest.join('=')); } catch { continue; }
    if (value === rejected) continue;
    if (cached?.value === value) {
      if (cached.until > now) return cached;
      continue;
    }
    const at = issuedAt(value);
    if (at !== null && at <= now && at + REUSE_MS > now) return { value, until: at + REUSE_MS };
  }
  return cached && cached.until > now ? cached : null;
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
  cached = { value: token, until: Date.now() + REUSE_MS };
  return token;
}

export function csrfHeaders(): Record<string, string> {
  const token = current();
  if (!token) throw new Error('csrfHeaders: no token for this origin — call ensureCsrfToken() first.');
  return { 'X-CSRF-Token': token.value };
}
