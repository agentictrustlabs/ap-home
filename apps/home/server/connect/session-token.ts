// Spec 426 §5 — THE PRODUCTION SESSION SEAM: an id_token for the signed-in person's OWN agent, scoped to
// ONE registered client, minted from the Home session they already hold.
//
//   POST /connect/session-token { client_id, as? }      Authorization: Bearer <home session | registered-client id_token>
//   → { id_token, expires_in, sub, aud }
//
// WHY. The runtime's executor-invoke step calls an executor AS the run's principal, and the executor
// verifies a Home id_token for its own client. Until now the runtime could obtain one only through
// `demo-signin { as }`, which mints for seeded demo personas — a real person's invoke refused with
// "could not obtain a session". The credential that proves the person is the Home session the runtime
// already runs under; this route turns it into the executor's id_token without a second ceremony.
//
// WHAT IT NEVER DOES. It mints for the SESSION'S OWN AGENT only. `as` is accepted for the caller's
// convenience (the runtime names the run's principal) and REFUSED when it is not that agent: acting
// as an organization, a team or another person is a mandate question, not a session question
// (spec 426 §6/§8 — v1 is self-acting). The audience is a registered client, never a free string, so
// the token cannot be replayed to an app the Home does not know. Nothing here is a grant: the executor
// re-runs its own authority server-side (ADR-0041 — the bearer is an ingress envelope).
import { browserAppTtl } from '../_lib/session-ttl';
import { importJwks, mintIdToken } from '@agenticprimitives/connect';
import { idTokenIsDemo, mintIdTokenWithProvenance, principalIsDemo } from '../_lib/demo-provenance';
import { verifySession } from '../_lib/home-session';
import { appMayBear, verifyIdTokenForRelyingClient } from '../_lib/person-bearer';
import { getServer, resolveOrigin, ownIssuer, type FnContext } from '../_lib/server-broker';
import { resolveClient } from '../_lib/oidc-registry';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...cors } });

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

type Payload = { aud?: unknown; exp?: unknown; demo_custodian?: unknown; sub?: unknown };
function payloadOf(token: string): Payload | null {
  try {
    const seg = token.split('.')[1] ?? '';
    return JSON.parse(atob(seg.replace(/-/g, '+').replace(/_/g, '/'))) as Payload;
  } catch {
    return null;
  }
}
function unverifiedAud(token: string): string | null {
  const aud = payloadOf(token)?.aud;
  return typeof aud === 'string' ? aud : null;
}

/** The address a CAIP-10 subject names, lower-cased, or '' when it is not one. */
const addressOf = (sub: string): string => (sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as { client_id?: string; as?: string; session?: string } | null;
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(body?.session ?? '').trim();
  if (!token) return json({ error: 'a Home session is required (Authorization: Bearer …)' }, 401);

  const clientId = String(body?.client_id ?? '').trim();
  if (!clientId) return json({ error: 'client_id is required' }, 400);
  const client = await resolveClient(env, clientId);
  if (!client) return json({ error: `"${clientId}" is not a registered client` }, 400);

  // The same two readings channels.ts gives a bearer: the Home's own portal session, else an id_token
  // for a registered relying app (an app driving the Home on the signed-in person's behalf).
  const { jwks, signer, directory } = await getServer(env);
  const keys = await importJwks(jwks);
  const iss = ownIssuer(request, env);
  let v = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: iss }, env);
  // A token minted from an app's token expires no later than the token presented.
  let notAfter: number | null = null;
  // Spec 448 rule 3 — a token minted from a demo-made session or a demo-marked app token is marked too.
  let demo = v.ok && principalIsDemo(env, (v.session as { principal?: { kind?: string; id?: string; madeBy?: string } }).principal);
  if (!v.ok) {
    const aud = unverifiedAud(token);
    // Spec 426 allows a typed app session to renew only for that same app.
    // An ID token also needs the curated session-token permission.
    if (aud && (await resolveClient(env, aud))) {
      // Verify a signed app session first, then the app's distinct ID token type.
      v = await verifySession(token, { keys, expectedAud: aud, expectedIss: iss }, env);
      // The app's own ID TOKEN only when its curated entry lists this route (`home_api_bearer`).
      const sa = v.ok || !appMayBear(aud, 'session-token') ? null : await verifyIdTokenForRelyingClient(env, token, keys, iss);
      if (sa) {
        // Preserve the verified demo subject's chain on renewal. The verifier
        // returns only its address, which cannot identify a chain on its own.
        const subject = payloadOf(token)?.sub;
        const sub = idTokenIsDemo(token) && typeof subject === 'string' ? subject : sa;
        v = { ok: true, session: { sub } } as unknown as typeof v;
      }
      // AN APP'S TOKEN MINTS FOR THAT APP ONLY. A token for another app comes from the person's own Home session (the
      // first reading above). Checked only once the token has verified, so an unverifiable token is still 401.
      if (v.ok && aud !== clientId) return json({ error: 'an app’s token can be renewed for that app only; a token for another app needs the person’s Home session' }, 403);
      // Read only after the token verified (signature, issuer, audience, expiry), so the expiry is ours, not the caller's.
      const exp = payloadOf(token)?.exp;
      if (v.ok) notAfter = typeof exp === 'number' && Number.isFinite(exp) ? exp : 0;
      if (v.ok) demo = idTokenIsDemo(token) || principalIsDemo(env, (v.session as { principal?: { kind?: string; id?: string; madeBy?: string } }).principal);
    }
  }
  if (!v.ok) return json({ error: 'session not verified' }, 401);

  // Carry only the address from the verified session or the verified app token.
  const custodian = v.session.principal?.kind === 'siwe-eoa'
    ? v.session.principal.id
    : payloadOf(token)?.demo_custodian;
  const sub = v.session.sub;
  const self = addressOf(sub);
  if (!self) return json({ error: 'the session names no agent' }, 401);
  const asRaw = String(body?.as ?? '').trim().toLowerCase();
  if (asRaw && asRaw !== self) {
    return json({ error: 'this session can mint for its own agent only — acting as another agent is a mandate, not a session' }, 403);
  }

  let agentName: string | undefined;
  try {
    const view = await directory.agent(sub);
    agentName = view?.facets?.name ?? undefined;
  } catch {
    agentName = undefined;
  }
  const appTtl = browserAppTtl(env, clientId, demo);
  const ttl = notAfter === null ? appTtl : Math.min(appTtl, notAfter - Math.floor(Date.now() / 1000));
  if (ttl <= 0) return json({ error: 'session not verified' }, 401);
  const idToken = await mintIdTokenWithProvenance(
    { iss: resolveOrigin(request, env), sub: sub as Parameters<typeof mintIdToken>[0]['sub'], aud: clientId, ttlSeconds: ttl, ...(agentName ? { agentName } : {}) },
    signer,
    demo,
    demo && typeof custodian === 'string' ? custodian : undefined,
  );
  return json({ id_token: idToken, expires_in: ttl, sub, aud: clientId });
};
