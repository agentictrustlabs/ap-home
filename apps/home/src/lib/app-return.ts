// A person who came from an app and has no deployed account yet. An app's permission is recorded on the network, so it
// needs that account; private sign-in alone cannot answer it. The app's request is kept in THIS tab while the person
// decides, and Home goes back to it after the account is set up. It is this Home's own address and nothing more: the
// request is read and checked again from the start when it opens, and keeping it grants nothing.
const KEY = 'ap:app-request';
const MAX_AGE = 15 * 60_000; // a private session's own length

/** This Home's own path with an app's request in it, or null. Never another address. */
function requestAt(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 8192) return null;
  try {
    const url = new URL(path, window.location.origin);
    return url.origin === window.location.origin && url.searchParams.get('client_id') && url.searchParams.get('redirect_uri') && url.searchParams.get('code_challenge')
      ? url.pathname + url.search : null;
  } catch { return null; }
}

/** Keep the request on the page now, if there is one. Another sign-in without one forgets an earlier request. */
export function keepAppRequest(): void {
  const path = requestAt(window.location.pathname + window.location.search);
  try {
    if (path) sessionStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() }));
    else sessionStorage.removeItem(KEY);
  } catch { /* Without storage the person opens the app again. */ }
}

/** The request on the page, else the one kept in this tab. */
export function waitingAppRequest(): string | null {
  const here = requestAt(window.location.pathname + window.location.search);
  if (here) return here;
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { path?: unknown; at?: unknown } | null;
    const age = typeof kept?.at === 'number' ? Date.now() - kept.at : -1;
    return age >= 0 && age < MAX_AGE ? requestAt(kept!.path) : null;
  } catch { return null; }
}

export function forgetAppRequest(): void { try { sessionStorage.removeItem(KEY); } catch { /* It ends by itself. */ } }

/** Where a finished setup goes: back to the app's request, else Today. The person just chose this agent, so Home does
 *  not ask which one to use (the same per-request mark the sign-in page sets). */
export function afterSetup(): string {
  const path = waitingAppRequest();
  forgetAppRequest();
  if (!path) return '/';
  const q = new URL(path, window.location.origin).searchParams;
  try { sessionStorage.setItem(`ap_chooser:${q.get('state') || q.get('code_challenge')}`, '1'); } catch { /* It asks. */ }
  return path;
}
