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

/**
 * What the person is told the app is called. A registered name stands, except a Studio workspace's: its `name` is the
 * short workspace id it was launched under ("teams"), not something anybody called it, and a workspace registers no
 * other. Its pages are this Home's own estate's, so it goes by the Home's name when one is given.
 */
export function appDisplayName(app: Pick<Client, 'client_id' | 'name'>, brand?: string): string {
  if (app.client_id.startsWith('ws-') && brand?.trim()) return brand.trim();
  return app.name?.trim() || app.client_id;
}

export function namingAppRequest(search: string, apps: readonly Client[], brand?: string): NamingAppRequest | null {
  const q = new URLSearchParams(search), client = q.get('app'), returnTo = q.get('return') ?? '';
  const app = client ? apps.find((a) => a.client_id === client) : undefined;
  if (!app || !app.redirect_uris.includes(returnTo)) return null;
  return { clientId: app.client_id, appName: appDisplayName(app, brand), returnTo, suggest: suggestedLabel(q.get('suggest')) };
}

// ONE OK (`/approve-name?app=<client_id>&return=<uri>&name=<label>`): the person chose the name in the app; this Home
// shows it once and asks for a yes. Checked exactly as the request above is. There is no editor here: a name that
// cannot be had goes back to the app, which asks again.
export interface ApproveNameRequest { clientId: string; appName: string; returnTo: string; label: string }

export function approveNameRequest(search: string, apps: readonly Client[], brand?: string): ApproveNameRequest | null {
  const asked = namingAppRequest(search, apps, brand);
  const label = suggestedLabel(new URLSearchParams(search).get('name'));
  // Three characters at least, as every claim route requires.
  return asked && label.length >= 3 ? { clientId: asked.clientId, appName: asked.appName, returnTo: asked.returnTo, label } : null;
}

/** Back to the app to choose again: `name_taken=<label>&why=<reason>`. */
export function nameTakenReturnUrl(returnTo: string, label: string, why?: string | null): string {
  const url = new URL(returnTo);
  url.searchParams.set('name_taken', label);
  // Why, in the naming service's own word for it (`/connect/name-check` `reason`), so the app can say it again.
  if (why && /^[a-z_]{1,40}$/.test(why)) url.searchParams.set('why', why);
  return url.href;
}

export type ApproveNameView = 'invalid' | 'loading' | 'already' | 'not-ready' | 'elsewhere' | 'confirm';
/**
 * Which of its faces the sheet shows, before anything is asked of the chain. `route` is where this Home's people's
 * names are claimed (lib/person-name-route.ts); `priced` is an ending this chain sells itself, which needs the
 * person's own payment steps and is done on the Naming page.
 */
export function approveNameView(s: { request: ApproveNameRequest | null; heldName: string | null | undefined; address: string | null | undefined; deployed: boolean;
  route: 'checking' | 'local' | 'commons' | 'unavailable'; priced: boolean }): ApproveNameView {
  if (!s.request) return 'invalid';
  if (s.heldName?.trim()) return 'already';
  if (!s.address || !s.deployed) return 'not-ready';
  if (s.route === 'checking') return 'loading';
  if (s.route === 'unavailable' || (s.route === 'local' && s.priced)) return 'elsewhere';
  return 'confirm';
}

/** The way back, saying which label the person holds: `named=<label>`. */
export function namingReturnUrl(returnTo: string, name: string): string {
  const url = new URL(returnTo);
  const label = name.trim().toLowerCase().split('.')[0] ?? '';
  if (label) url.searchParams.set('named', label);
  return url.href;
}
