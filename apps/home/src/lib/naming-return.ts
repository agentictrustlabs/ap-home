// AN APP SENDS A PERSON TO NAME THEMSELVES, AND GETS THEM BACK: `/naming?app=<client_id>&return=<uri>&suggest=<label>`.
// The app and the way back are checked as the invitation page checks its own (`/organization-invitation`): the app is a
// registered client and `return` is one of its registered redirect addresses, exactly. Anything else is no request at
// all, and Naming is the page it always was. The name on the return is a hint for the app's page; the app reads the
// name itself (the id_token's `agent_name`, or the naming service) before it relies on it.
import type { RelyingApp } from '../whitelabel/schema';

export interface NamingAppRequest { clientId: string; appName: string; returnTo: string; /** A label to offer, or '' — never claimed for the person. */ suggest: string }

type Client = Pick<RelyingApp, 'client_id' | 'name' | 'redirect_uris'>;

/** A label as the claim field takes it: lower case, letters, digits and hyphens, no hyphen at either end, 63 at most. */
export function suggestedLabel(raw: string | null | undefined): string {
  return (raw ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 63).replace(/^-+|-+$/g, '');
}

export function namingAppRequest(search: string, apps: readonly Client[]): NamingAppRequest | null {
  const q = new URLSearchParams(search), client = q.get('app'), returnTo = q.get('return') ?? '';
  const app = client ? apps.find((a) => a.client_id === client) : undefined;
  if (!app || !app.redirect_uris.includes(returnTo)) return null;
  return { clientId: app.client_id, appName: app.name ?? app.client_id, returnTo, suggest: suggestedLabel(q.get('suggest')) };
}

/** The way back, saying which label the person holds: `named=<label>`. */
export function namingReturnUrl(returnTo: string, name: string): string {
  const url = new URL(returnTo);
  const label = name.trim().toLowerCase().split('.')[0] ?? '';
  if (label) url.searchParams.set('named', label);
  return url.href;
}
