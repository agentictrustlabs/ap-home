// The browser's side of account-only Email Verified (`POST /connect/estate-account-email`). A view comes back, or
// for a download the credential with what a stranger needs to check it.
import type { AccountEmailFile, AccountEmailView } from '@ap-home/shared/account-email';
import { ensureCsrfToken, resetCsrf } from '../csrf';

/** `off`: this Home does not offer it to this person, and shows nothing. `blocked`: it does, and could not be read. */
export type AccountEmailRead = { kind: 'off' } | { kind: 'blocked'; reason: 'renew-grant' | 'unavailable' } | { kind: 'ready'; view: AccountEmailView };

async function send(token: string, action: 'status' | 'connect' | 'export') {
  const r = await fetch('/connect/estate-account-email', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() }, body: JSON.stringify({ action }) });
  return { r, body: await r.json().catch(() => null) as { enabled?: boolean; error?: string; view?: AccountEmailView; file?: AccountEmailFile } | null };
}

export async function requestAccountEmail(token: string, action: 'status' | 'connect', retry = true): Promise<AccountEmailRead> {
  try {
    const { r, body } = await send(token, action);
    if (r.ok && body?.enabled === false) return { kind: 'off' };
    if (r.ok && body?.enabled === true && typeof body.view?.held === 'boolean') return { kind: 'ready', view: body.view };
    if (r.status === 403 && body?.error === 'csrf invalid' && retry) { resetCsrf(); return requestAccountEmail(token, action, false); }
    return { kind: 'blocked', reason: body?.error === 'credential_vault_grant_required' ? 'renew-grant' : 'unavailable' };
  } catch { return { kind: 'blocked', reason: 'unavailable' }; }
}
/** The person's own copy. The agent checks it again first: null when it is not valid now, or could not be read. */
export async function exportAccountEmail(token: string, retry = true): Promise<AccountEmailFile | null> {
  const { r, body } = await send(token, 'export');
  if (r.status === 403 && body?.error === 'csrf invalid' && retry) { resetCsrf(); return exportAccountEmail(token, false); }
  return r.ok && body?.file ? body.file : null;
}
