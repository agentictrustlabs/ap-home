// The only ordinary app request setup may resume is a fresh, interactive site
// login on this Home. Never replay a work request or a restricted workspace
// consent. This tab carries navigation only. The grant endpoint reauthorizes it.
const KEY = 'ap:app-request';
const GOOGLE = 'ap:google-setup';
const REVIEW = 'ap:workspace-review';
const MAX_AGE = 15 * 60_000;
const loginFields = new Set(['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'nonce',
  'code_challenge', 'code_challenge_method', 'agent_name', 'delegate', 'delegation_template', 'template', 'mode']);
const companion = ['workspace_key', 'workspace_redirect', 'workspace_state', 'workspace_challenge'];
// The two permissions an app asks for when a person signs in. `ask-as-me` also lets the app ask that person's agent as
// them; its registration must allow it, and the person still approves it after setup. Everything else is an action.
const loginTemplates = new Set(['site-login', 'ask-as-me']);
const templateOf = (q: URLSearchParams) => q.get('delegation_template') ?? q.get('template') ?? '';

/** The one shape of app request that may outlast a sign-in. The server checks it again. */
export const appRequestPath = (path: unknown) => requestAt(path);

// Only an interactive login can carry an alternative workspace request. Keep
// it out of app-access, the deployment flow and its Google return entirely.
function requestAt(path: unknown, allowWorkspace = false): string | null {
  if (typeof path !== 'string' || !path.startsWith('/?') || path.length > 8192 || path.includes('#')) return null;
  const q = new URLSearchParams(path.slice(2));
  const paired = companion.some(k => q.has(k));
  if (paired && (!allowWorkspace || templateOf(q) !== 'site-login' || q.has('mode') || !q.get('delegate') ||
      !companion.every(k => q.get(k)) ||
      new Set(['state', 'code_challenge', 'workspace_state', 'workspace_challenge'].map(k => q.get(k))).size !== 4)) return null;
  if ([...q.keys()].some(k => (!loginFields.has(k) && !companion.includes(k)) || q.getAll(k).length !== 1) ||
      !q.get('client_id') || !q.get('redirect_uri') || q.get('agent_name') ||
      q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' ||
      !/^[\w-]{43}$/.test(q.get('code_challenge') ?? '') || !/^[\w.-]{16,256}$/.test(q.get('state') ?? '') ||
      (q.has('template') && q.has('delegation_template')) ||
      (q.has('mode') && q.get('mode') !== 'popup') || !loginTemplates.has(templateOf(q))) return null;
  return path;
}

/** An app asked for the account to be chosen again ("Use a different account"). */
export function chooseAccount(): boolean {
  const { pathname, search } = window.location, asked = new URLSearchParams(search).get('prompt');
  return pathname === '/' && (asked === 'select_account' || asked === 'login');
}
/** Signing in answers that wish, so the request that waits no longer carries it. */
function withoutPrompt(search: string): string {
  const q = new URLSearchParams(search);
  if (!q.has('prompt')) return search;
  if (companion.some(k => q.has(k)) && (q.getAll('prompt').length !== 1 || !chooseAccount())) return search;
  q.delete('prompt');
  return '?' + q;
}

export function keepAppRequest(agent?: string): void {
  const { pathname, search, hash } = window.location;
  const path = requestAt(pathname + withoutPrompt(search) + (hash || ''), true);
  forgetAppRequest();
  try {
    if (path) sessionStorage.setItem(KEY, JSON.stringify({ path, agent, at: Date.now() }));
  } catch { /* Without storage the person opens the app again. */ }
}

export function waitingAppRequest(agent: string): string | null {
  const { pathname, search, hash } = window.location;
  if (hash || pathname !== '/') return null;
  if (search) return requestAt('/' + search, true);
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    const age = typeof kept?.at === 'number' ? Date.now() - kept.at : -1;
    if (age >= 0 && age < MAX_AGE && (!kept.agent || kept.agent === agent)) return requestAt(kept.path, true);
  } catch { /* Ignore broken or unavailable storage. */ }
  return null;
}

export function forgetAppRequest(): void {
  try { sessionStorage.removeItem(KEY); sessionStorage.removeItem(GOOGLE); sessionStorage.removeItem(REVIEW); } catch { /* Limited lifetime. */ }
}

// Carry the expected account across just the same-tab hop to review. This
// records navigation only. The gate checks the cookie and the exact callback.
export function openWorkspaceReview(path: string, agent: string): void {
  if (!path.startsWith('/workspace-access?') || path.includes('#')) throw Error('Invalid workspace request');
  forgetAppRequest();
  sessionStorage.setItem(REVIEW, JSON.stringify({ path, agent, at: Date.now() }));
  window.location.replace(path);
}

export function takeWorkspaceOwner(): string | undefined {
  try {
    const raw = sessionStorage.getItem(REVIEW);
    sessionStorage.removeItem(REVIEW);
    const mark = JSON.parse(raw ?? 'null');
    const { pathname, search, hash } = window.location;
    const age = typeof mark?.at === 'number' ? Date.now() - mark.at : -1;
    if (age >= 0 && age < 60_000 && !hash && pathname === '/workspace-access' && mark.path === pathname + search &&
        typeof mark.agent === 'string' && /^0x(?!0{40}$)[a-f0-9]{40}$/.test(mark.agent)) return mark.agent;
  } catch { /* A standalone review never redirects on cancellation. */ }
}

// Explicit destinations only. These pages let the owner review a change.
// Going there does not publish a name, change custody or sign a grant.
export function setupFeature(path: string) {
  if (path === '/naming') return { path, label: 'Choose a public name' };
  if (path === '/security/sign-in') return { path, label: 'Manage sign-in methods' };
  return null;
}
/** Spec 471 step 2 is on for this Home (`NEXT_PUBLIC_RESERVED_APPS=1`, set only once this estate's private gate has the
 *  same feature), or for this browser alone while it is tried. This changes what is offered. The gate decides. */
export function reservedAppsOn(): boolean {
  if (process.env.NEXT_PUBLIC_RESERVED_APPS === '1') return true;
  try { return localStorage.getItem('ap_try_reserved_apps') === '1'; } catch { return false; }
}

/** `reserved`: the app also works before deployment (spec 471), so setup is offered and never required. */
export type SetupTarget = { path: string; label: string; app?: boolean; reserved?: boolean; workspaceReview?: string };

/** Resolve the registered app and exact redirect before showing any setup offer. */
export async function setupApp(path: string): Promise<SetupTarget | null> {
  if (!requestAt(path, true)) return null;
  try {
    const { primeRelyingClient } = await import('./relying-clients');
    const { clientAllowsRedirect, clientAllowsTemplate } = await import('./oidc-clients');
    const q = new URLSearchParams(path.slice(2)), id = q.get('client_id')!;
    const client = await primeRelyingClient(id), redirect = q.get('redirect_uri')!;
    if (!client || client.client_id !== id || !clientAllowsRedirect(client, redirect) ||
        !clientAllowsTemplate(client, templateOf(q)) || !client.delegate ||
        (q.has('delegate') && q.get('delegate')!.toLowerCase() !== client.delegate.toLowerCase()) ||
        (q.has('scope') && q.get('scope')!.split(' ').some(s => !client.allowed_scopes.includes(s)))) return null;
    const label = client.name || new URL(redirect).host;
    if (q.has('workspace_key')) {
      // Keep the workspace schema off the ordinary sign-in path. Only the
      // separately registered workspace callback can pass the gate's review.
      const { workspaceRequest } = await import('@ap-home/shared/workspace-session');
      const request = workspaceRequest.parse({ client_id: id, redirect_uri: q.get('workspace_redirect'),
        state: q.get('workspace_state'), session_key: q.get('workspace_key'),
        code_challenge: q.get('workspace_challenge'), code_challenge_method: 'S256' });
      const site = new URL(redirect);
      if (site.protocol !== 'https:' || site.username || site.password || site.origin !== new URL(request.redirect_uri).origin ||
          request.redirect_uri === redirect) return null;
      return { path, label, app: true, workspaceReview: '/workspace-access?' + new URLSearchParams(request) };
    }
    return { path, label, app: true,
      ...(reservedAppsOn() && client.reserved_records && templateOf(q) === 'ask-as-me' && client.ask_delegate && { reserved: true }) };
  } catch { return null; }
}

type GoogleSession = { agent: string; method: string; expires?: number };
// A provider round trip returns to /. The server independently requires the
// browser-bound one-use Google result and the original, active private cookie.
export function rememberGoogleSetup(session: GoogleSession, epoch: string | undefined, target?: SetupTarget) {
  if (target?.workspaceReview) throw Error('Workspace access requires review');
  if (!epoch || session.method !== 'google' || !session.expires || session.expires * 1000 <= Date.now()) throw Error('Missing session');
  forgetAppRequest();
  sessionStorage.setItem(GOOGLE, JSON.stringify({ agent: session.agent, expires: session.expires,
    epoch, path: target?.path ?? '/', at: Date.now() }));
}

export function googleSetupPath(session: GoogleSession, epoch: string | undefined): string | null {
  try {
    const mark = JSON.parse(sessionStorage.getItem(GOOGLE) ?? 'null');
    const { pathname, search, hash } = window.location;
    if (!epoch || !mark || pathname !== '/' || search || hash || session.method !== 'google' ||
        mark.agent !== session.agent || mark.epoch !== epoch || !session.expires || session.expires !== mark.expires ||
        session.expires * 1000 <= Date.now() || typeof mark.at !== 'number' ||
        mark.at > Date.now() || Date.now() - mark.at >= 300_000) return null;
    return mark.path === '/' || setupFeature(mark.path) ? mark.path : requestAt(mark.path);
  } catch { return null; }
}

export function afterSetup(target?: SetupTarget): string {
  forgetAppRequest();
  if (!target) return '/';
  if (!target.app) return setupFeature(target.path)?.path ?? '/';
  const path = requestAt(target.path);
  if (!path) return '/';
  const state = new URLSearchParams(path.slice(2)).get('state');
  try { sessionStorage.setItem('ap_chooser:' + state, '1'); } catch { /* Ask again. */ }
  return path;
}
