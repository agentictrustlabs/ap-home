// The browser's side of account-only Email Verified (`POST /connect/estate-account-email`). Only a view comes back.
import type { AccountEmailView } from '@ap-home/shared/account-email';
import { ensureCsrfToken, resetCsrf } from '../csrf';

/** `off`: this Home does not offer it to this person, and shows nothing. `blocked`: it does, and could not be read. */
export type AccountEmailRead = { kind: 'off' } | { kind: 'blocked'; reason: 'renew-grant' | 'unavailable' } | { kind: 'ready'; view: AccountEmailView };

export async function requestAccountEmail(token: string, action: 'status' | 'connect', retry = true): Promise<AccountEmailRead> {
  try {
    const r = await fetch('/connect/estate-account-email', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() }, body: JSON.stringify({ action }) });
    const body = await r.json().catch(() => null) as { enabled?: boolean; error?: string; view?: AccountEmailView } | null;
    if (r.ok && body?.enabled === false) return { kind: 'off' };
    if (r.ok && body?.enabled === true && typeof body.view?.held === 'boolean') return { kind: 'ready', view: body.view };
    if (r.status === 403 && body?.error === 'csrf invalid' && retry) { resetCsrf(); return requestAccountEmail(token, action, false); }
    return { kind: 'blocked', reason: body?.error === 'credential_vault_grant_required' ? 'renew-grant' : 'unavailable' };
  } catch { return { kind: 'blocked', reason: 'unavailable' }; }
}
