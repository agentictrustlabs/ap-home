// Optional relying-app projections of Home's existing friends view.
// An app cannot approve its own access or name another person.
import { friendsOf, type FriendsDeps } from './friends.js';

type Env = { PRESENCE?: DurableObjectNamespace; ESTATE_ID?: string };
const permitted = (env: Env, app: string) => env.ESTATE_ID === 'faithnet' && app === 'saltexchange';

/** Call with allow set ONLY after authenticating the person's Home session. */
export async function friendAccess(env: Env, person: string, app: string, allow?: boolean) {
  const ns = env.PRESENCE;
  if (!permitted(env, app) || !ns) return null;
  const resp = await ns.get(ns.idFromName(person.toLowerCase())).fetch('https://presence/', {
    method: 'POST', body: JSON.stringify({ op: 'requests', app, allow }),
  });
  if (!resp.ok) return null;
  const data = await resp.json() as {until?: unknown};
  return typeof data.until === 'number' ? data.until : null;
}

export async function relationshipView(
  env: Env, deps: FriendsDeps, who: {sa: string; app: string}, view: 'relationships' | 'mutual',
) {
  if (!permitted(env, who.app) || !deps.survey || !deps.readRecords || !deps.readSubjectRecord) return null;
  const person = who.sa.toLowerCase();
  // The route cannot write or migrate vault records, even when called from Home.
  const {friends, requests, requested, ended} = await friendsOf(
    {...deps, writeSubjectRecord: undefined}, person, view === 'mutual' ? 'mutual' : 'display',
  );
  if (view === 'mutual') {
    // Name and ID only. No pending offers, grants, private labels, photos or presence.
    return {ok: true, view, person, friends: friends.map(({agent, name, profileName}) =>
      ({agent, name, ...(profileName ? {profileName} : {})}))};
  }
  const until = await friendAccess(env, person, who.app);
  const result = {ok: true, view, person, friends};
  return until && until > Date.now()
    ? {...result, requests, requested, ended}
    : {...result, requestsAtHome: true};
}
