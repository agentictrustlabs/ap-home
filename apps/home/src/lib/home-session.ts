// The Home session (broker id_token) this browser is connected with, for the runtime routes that now require
// one: sponsored/relayed userOps and the InteractionsDO grant store (audit H-16 / P3-6). It is the SAME stored
// session the portal opened (localStorage, then the parent-domain SSO cookie) — no second credential. Empty
// string when there is none (sign-up before the first session); callers then omit `session` and the runtime
// decides, rather than the Home inventing one.
import { readSsoCookie } from './sso-cookie';

export const SESSION_STORAGE_KEY = 'agenticprimitives:demo-sso:session';

export function homeSessionToken(): string {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    const t = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
    if (t) return t;
  } catch { /* fall through */ }
  try { return readSsoCookie()?.token ?? ''; } catch { return ''; }
}

/** `{ session }` to spread into a request body, or `{}` when no session exists. */
export function sessionField(token?: string | null): { session?: string } {
  const t = token || homeSessionToken();
  return t ? { session: t } : {};
}
