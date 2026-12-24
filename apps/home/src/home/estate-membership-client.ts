// The browser's side of the membership ceremony (the runtime's POST /session/estate-membership). Only the view comes
// back; the credential comes only from `export`, at the holder's own request. Nothing is kept in the browser.
import type { MembershipExport, MembershipView } from '@ap-home/shared/estate-membership';
import { ensureCsrfToken, resetCsrf } from '../csrf';

/** Why there is no view: the estate has no issuer, the session cannot act, the vault grant needs renewing, or it failed. */
export type MembershipGate = 'disabled' | 'signed-out' | 'custody' | 'renew-grant' | 'unavailable';

async function call(token: string, action: 'status' | 'connect' | 'export', retry = true): Promise<unknown | MembershipGate> {
  const response = await fetch('/a2a/session/estate-membership', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() },
    body: JSON.stringify({ action }),
  });
  if (response.status === 404) return 'disabled';
  if (response.status === 401) return 'signed-out';
  const body = await response.json().catch(() => null) as { error?: string } | null;
  if (response.status === 403) {
    if (body?.error === 'csrf invalid' && retry) { resetCsrf(); return call(token, action, false); }
    return body?.error === 'custody_required' ? 'custody' : 'unavailable';
  }
  if (response.status === 409 && body?.error === 'credential_vault_grant_required') return 'renew-grant';
  return response.ok && body ? body : 'unavailable';
}

const isView = (v: unknown): v is MembershipView => !!v && typeof v === 'object' && typeof (v as MembershipView).held === 'boolean';

/** `connect` asks the estate for the credential when none is held; it is safe to repeat (one request per connection). */
export async function readMembership(token: string, connect: boolean): Promise<MembershipView | MembershipGate> {
  const out = await call(token, connect ? 'connect' : 'status');
  return typeof out === 'string' ? out as MembershipGate : isView(out) ? out : 'unavailable';
}

export async function exportMembershipCredential(token: string): Promise<MembershipExport | null> {
  const out = await call(token, 'export') as MembershipExport | MembershipGate;
  return typeof out === 'object' && out?.format === 'vc+jwt' && typeof out.credential === 'string' ? out : null;
}
