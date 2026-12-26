// The browser's side of the estate's own credentials (Ring 0 spec 465 §6.3): ONE request to this Home's server
// (`POST /connect/estate-credentials`), which adds the sign-in code's receipt and asks the person's agent runtime for
// Estate Member and Email Verified together. Only views come back. Nothing is kept in the browser beyond this page's
// memory: the latest read per session, so the request made right after sign-in and the Credentials page share it.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { MembershipView } from '@ap-home/shared/estate-membership';
import { ensureCsrfToken, resetCsrf } from '../csrf';

export type EstateCredentialsRead =
  /** This estate issues no credential of its own (the runtime said `not_configured`). The page is as it was. */
  | { kind: 'off' }
  /** The session cannot ask: signed out, or its credential does not control the agent. Said before the runtime
   *  looks at the estate's settings, so nothing is known about what the estate issues. */
  | { kind: 'gate'; gate: 'signed-out' | 'custody' }
  /** The estate issues credentials, and this read could not be made. */
  | { kind: 'blocked'; reason: 'renew-grant' | 'unavailable' }
  | { kind: 'ready'; emailOffered: boolean; member: MembershipView; email?: MembershipView };

const isView = (v: unknown): v is MembershipView => !!v && typeof v === 'object' && typeof (v as MembershipView).held === 'boolean';

async function ask(token: string, action: 'connect' | 'status', begin = false, retry = true): Promise<EstateCredentialsRead> {
  const response = await fetch('/connect/estate-credentials', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() },
    body: JSON.stringify({ action, ...(begin ? { begin: true } : {}) }),
  });
  const body = await response.json().catch(() => null) as { error?: string; enabled?: boolean; emailOffered?: boolean; results?: { member?: unknown; email?: unknown } } | null;
  if (response.status === 404) return { kind: 'off' };
  if (response.status === 401) return { kind: 'gate', gate: 'signed-out' };
  if (response.status === 403) {
    if (body?.error === 'csrf invalid' && retry) { resetCsrf(); return ask(token, action, begin, false); }
    return body?.error === 'custody_required' ? { kind: 'gate', gate: 'custody' } : { kind: 'blocked', reason: 'unavailable' };
  }
  if (response.status === 409 && body?.error === 'credential_vault_grant_required') return { kind: 'blocked', reason: 'renew-grant' };
  const member = body?.results?.member, email = body?.results?.email;
  if (!response.ok || body?.enabled !== true || !isView(member)) return { kind: 'blocked', reason: 'unavailable' };
  const emailOffered = body.emailOffered === true && isView(email);
  return { kind: 'ready', emailOffered, member, ...(emailOffered ? { email: email as MembershipView } : {}) };
}

// ── the latest read, per session ────────────────────────────────────────────────────────────────────────────────
interface Entry { read: EstateCredentialsRead | null; at: number; inflight: Promise<EstateCredentialsRead> | null; asking?: 'connect' | 'status'; last?: 'connect' | 'status' }
let current: { token: string; entry: Entry } | null = null;
const listeners = new Set<() => void>();
const entryFor = (token: string): Entry => {
  // One session at a time: another person's read is never shown, and nothing accumulates.
  if (current?.token !== token) current = { token, entry: { read: null, at: 0, inflight: null } };
  return current.entry;
};
const tell = () => { for (const l of listeners) l(); };

/**
 * Ask the estate for the person's credentials (`connect`), or only read what is held (`status`). Safe to repeat: the
 * runtime asks the issuer only when nothing usable is held. A request already in flight for this session is shared,
 * and a read newer than `maxAgeMs` is returned as it is, so sign-in and the page opening make one request, not two.
 * `early` marks the request made at sign-in beside the vault's setup: an answer that is not a view is not kept.
 */
export function requestEstateCredentials(token: string, action: 'connect' | 'status' = 'connect', maxAgeMs = 0, early = false): Promise<EstateCredentialsRead> {
  const entry = entryFor(token);
  if (entry.inflight) {
    // A read in flight does not stand in for a connection: the connection is made once the read has answered.
    if (action === 'status' || entry.asking === 'connect') return entry.inflight;
    return entry.inflight.then(() => requestEstateCredentials(token, 'connect'));
  }
  // A recent read is reused. A recent `status` never stands in for a connection.
  if (entry.read && maxAgeMs > 0 && Date.now() - entry.at < maxAgeMs && (action === 'status' || entry.last === 'connect')) return Promise.resolve(entry.read);
  entry.asking = action;
  const run = ask(token, action).catch((): EstateCredentialsRead => ({ kind: 'blocked', reason: 'unavailable' })).then((read) => {
    if (current?.entry === entry) {
      // The request made at sign-in, before the person's vault is ready (spec 466 L7), only starts the estate's part.
      // Its refusal is expected and is not what the page shows: the request made once the vault is ready is.
      if (!(early && read.kind !== 'ready' && read.kind !== 'off')) { entry.read = read; entry.at = Date.now(); entry.last = action; }
      entry.inflight = null; tell();
    }
    return read;
  });
  entry.inflight = run;
  return run;
}

// ── a new person (spec 466 L7) ──────────────────────────────────────────────────────────────────────────────────
let begun: { token: string; request: Promise<EstateCredentialsRead> } | null = null;

/**
 * BEGIN, the moment a new person's agent exists: the estate's part of both issuances runs while her vault is being set
 * up. Once per session. It is not the request the page shows and nothing waits for it: `finishEstateCredentials` is made
 * when her vault can keep a credential, and the issuer joins it to what this one started. A failure here says nothing.
 */
export function beginEstateCredentials(token: string): Promise<EstateCredentialsRead> {
  if (begun?.token === token) return begun.request;
  const entry = entryFor(token);
  const request = ask(token, 'connect', true).catch((): EstateCredentialsRead => ({ kind: 'blocked', reason: 'unavailable' })).then((read) => {
    // A whole answer (the vault was ready after all, or this estate issues nothing) is kept, unless a later request has one.
    if ((read.kind === 'ready' || read.kind === 'off') && current?.entry === entry && !entry.inflight && !entry.read) {
      entry.read = read; entry.at = Date.now(); entry.last = 'connect'; tell();
    }
    return read;
  });
  begun = { token, request };
  return request;
}
export const estateCredentialsBegun = (token: string): boolean => begun?.token === token;

/** The request that keeps the credentials, once the vault key and the grant are in place. Whoever sees that first asks;
 *  another caller in this session shares the request in flight or its answer. */
export function finishEstateCredentials(token: string): Promise<EstateCredentialsRead> {
  const { read, last } = entryFor(token);
  if (last === 'connect' && (read?.kind === 'ready' || read?.kind === 'off')) return Promise.resolve(read);
  return requestEstateCredentials(token, 'connect');
}

/** Forget the read (sign-out, tests). */
export function forgetEstateCredentials(): void { current = null; begun = null; tell(); }

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/**
 * The estate's credentials for this session. `connect` makes the request when the component mounts (the Credentials
 * page: opening it is a connection); without it the hook only shows what a request elsewhere found, and asks once
 * with `status` if none has been made.
 */
export function useEstateCredentials(token: string | null, connect = false): { read: EstateCredentialsRead | null; refresh: (action?: 'connect' | 'status') => Promise<EstateCredentialsRead | null> } {
  const read = useSyncExternalStore(subscribe, () => (token && current?.token === token ? current.entry.read : null), () => null);
  useEffect(() => {
    if (!token) return;
    // Sign-in asked a moment ago: use that answer rather than asking the estate twice in one page load.
    void requestEstateCredentials(token, connect ? 'connect' : 'status', connect ? 5_000 : Number.MAX_SAFE_INTEGER);
  }, [token, connect]);
  const refresh = useCallback(async (action: 'connect' | 'status' = 'connect') => (token ? requestEstateCredentials(token, action) : null), [token]);
  return { read, refresh };
}
