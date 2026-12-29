import { sessionEnded } from './signout-time';
// THE PERSON BEHIND A BEARER — a Home session, or an id_token this Home minted for a registered relying app (the
// app's sign-in: the reader holds one, never a Home session). Either names the person's smart agent; what that
// person may then do is still each endpoint's (and the agent's) to decide.
import { importJwks, verifyIdToken } from '@agenticprimitives/connect';
import { verifySession } from './home-session';
import { getServer, ownIssuer, type FnContext } from './server-broker';
// Curated white-label entries AND member-registered ones (server/_lib/oidc-registry.ts).
import { resolveClient } from './oidc-registry';
import { getClient as getCuratedClient } from '../../src/lib/oidc-clients';
import type { HomeApiBearerRoute } from '../../src/whitelabel/schema';

/**
 * MAY THIS APP'S OWN TOKEN BE THE BEARER ON THIS HOME ROUTE? (GC audit, gcid adcc4cb7; ap-home's route list)
 *
 * Any signed-in person can register an app, and every person who signs in to it hands it an id_token. Accepting that
 * token as the person on every route let any app act as them at their Home and read their organizations' grants. So an
 * app's id_token is accepted only on the routes its CURATED registry entry lists in `home_api_bearer`. A
 * member-registered app is never in the curated registry, so it never qualifies. A Home session is unaffected.
 */
export function appMayBear(clientId: string | null | undefined, route: HomeApiBearerRoute): boolean {
  if (!clientId) return false;
  return (getCuratedClient(clientId)?.home_api_bearer ?? []).includes(route);
}

/** Which app tokens `personFromBearer` accepts: any registered app's (only where the request confers nothing by
 *  itself), or the apps whose curated entry lists `route`. There is no default: every caller names its route. */
export type AppBearerPolicy = { apps: 'any' } | { apps: 'listed'; route: HomeApiBearerRoute };

/** The audience of a token, unverified — only to choose which policy applies before the token is verified. */
export function unverifiedAudOf(token: string): string | null {
  return audOf(token);
}

export interface BearerPerson {
  /** The person's agent address, lowercased. */
  person: string;
  token: string;
  /** `session` — a Home session (it can sign mail as them); `app` — a relying app's id_token, and which app. */
  via: 'session' | 'app';
  client?: string;
}

export async function personFromBearer(request: Request, env: FnContext['env'], policy: AppBearerPolicy): Promise<BearerPerson | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (v.ok) {
    const person = (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
    return person ? { person, token, via: 'session' } : null;
  }
  const client = audOf(token);
  if (policy.apps === 'listed' && !appMayBear(client, policy.route)) return null;
  const person = await verifyIdTokenForRelyingClient(env, token, keys, ownIssuer(request, env));
  if (!person) return null;
  return { person, token, via: 'app', client: client ?? undefined };
}

function audOf(token: string): string | null {
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { aud?: string };
    return typeof payload.aud === 'string' ? payload.aud : null;
  } catch { return null; }
}

/**
 * The nonce to STATE when an id_token arrives as an API bearer (spec 445 D5: the expectation is explicit).
 *
 * A nonce binds an id_token to the sign-in that requested it, and the RELYING APP checked it when it received
 * the token. On every later call the token is a bearer and no flow of ours sent a nonce, so there is nothing to
 * compare against. Stating `null` here meant "must carry none" — which refused EVERY real sign-in (the OIDC
 * flow always sets one) while `/connect/demo-signin` tokens (no nonce) passed, so only demo walks worked:
 * field.faithnet.io "couldn't load your workspaces", 2026-11-15. So the statement is the token's own nonce.
 * Signature, issuer, audience and expiry still decide.
 */
export function bearerNonce(payload: { nonce?: unknown }): string | null {
  return typeof payload.nonce === 'string' && payload.nonce.length > 0 ? payload.nonce : null;
}

/** Verify `token` as an id_token this Home minted for a REGISTERED relying client. The SIGNATURE is checked
 *  against our own JWKS (the real proof it's ours); iss is gated by the same `ownIssuer` predicate the
 *  session path uses (accepts apex/www/subdomain forms); aud must be a registered client_id. Returns the
 *  subject SA (lowercased) or null. */
export async function verifyIdTokenForRelyingClient(
  // `env` reaches the CLIENT REGISTRY — curated entries plus the member-registered ones, which
  // live in KV and therefore need the binding rather than a compiled-in table.
  env: FnContext['env'],
  token: string,
  keys: Awaited<ReturnType<typeof importJwks>>,
  isOwnIss: (iss: string) => boolean,
): Promise<string | null> {
  // Peek the unverified iss + aud, gate them cheaply, THEN verify (signature/iss/aud/exp) against exactly
  // those values. verifyIdToken's iss/aud checks are strict-equality, so we pass the peeked values — the
  // signature check against our JWKS is what actually authenticates; the gates constrain what we accept.
  let iss: string | undefined, aud: string | undefined, nonce: string | null = null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { iss?: string; aud?: string; nonce?: unknown };
    iss = typeof payload.iss === 'string' ? payload.iss : undefined;
    aud = typeof payload.aud === 'string' ? payload.aud : undefined;
    nonce = bearerNonce(payload);
  } catch { return null; }
  if (!iss || !isOwnIss(iss) || !aud || !(await resolveClient(env, aud))) return null;
  const r = await verifyIdToken(token, { keys, expectedIss: iss, expectedAud: aud, expectedNonce: nonce });
  if (!r.ok) return null;
  // Spec 471: a token for an account that is not deployed proves who signed in to the app, and opens nothing here.
  if ('account_state' in r.claims) return null;
  const sub = (r.claims.canonical_agent_id ?? r.claims.sub ?? '') as string;
  const person = sub.match(/0x[0-9a-fA-F]{40}$/)?.[0]?.toLowerCase();
  return person && !(await sessionEnded(env.AUTH_CODES, person, r.claims.iat)) ? person : null;
}

