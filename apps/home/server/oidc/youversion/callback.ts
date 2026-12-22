// GET /oidc/youversion/callback?code=...&state=...  (YouVersion's redirect_uri target)
//
// The real OIDC callback, mirroring server/oidc/google/callback.ts: retrieve the stashed PKCE/state
// context, exchange the code for tokens + verify the id_token (local provider — RS256/JWKS,
// alg-pinned, nonce), then treat the verified (iss, sub) as a credential facet, resolve it to a
// canonical agent (KMS custody for the Personal Home, spec 235), issue an aud-bound AgentSession, and
// deliver it via the §4a single-use code. YouVersion is a PUBLIC PKCE client (no client_secret) and is
// KMS-custodied exactly like Google — the demo-a2a bridge derives the custodian from (iss, sub), so the
// only differences from the Google handler are the provider module, the env vars, and `via=youversion`.
import { custodyUnavailable } from '../custody-unavailable';
import { HOME_SIGN_IN_TTL } from '../../_lib/session-ttl';
import { completeLogin, oidcFacetId, type OidcLoginAttemptStore, type OidcLoginAttemptV1 } from './provider';
import { newAuthCode, validateRedirectUri, importJwks, mintAgentSession } from '@agenticprimitives/connect';
import { verifySession } from '../../_lib/home-session';
import type { CanonicalAgentId, CredentialPrincipal } from '@agenticprimitives/types';
import { recordOidcFacet, readOidcFacet, readRotation } from '../../../src/lib/kv-indexer';
import { signBridgeCall } from '../../_lib/bridge-hmac';
import { CONNECT_DOMAIN } from '../../../src/lib/domain';
import { isSocialCustodyAud, isAllowedRelyingOrigin } from '../../../src/lib/oidc-clients';
import { startedInThisBrowser, withRecognition } from '../../_lib/recognition';
import { getServer, json, resolveOrigin, type Env, type FnContext } from '../../_lib/server-broker';

/** App-layer return-URL policy (mirrors the Google handler): trust this site's own apex + per-handle
 *  `https://<label>.<CONNECT_DOMAIN>/` portal homes (spec 232) in addition to REDIRECT_URI_ALLOWLIST. */
// SSO-OIDC-REDIRECT-FAILOPEN-1 / SSO-OIDC-BOOTSTRAP-EMAIL-LEAK-2 (2026-07-05 completeness audit): fail-CLOSED
// redirect validation — accept a return URL only if it matches the env allowlist, the relying-client
// registry, or our own portal. An empty allowlist must NOT bypass the check.
function redirectAllowed(allowlist: string | undefined, rpRedirect: string): boolean {
  const allow = (allowlist ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return validateRedirectUri(allow, rpRedirect) || isAllowedRelyingOrigin(rpRedirect) || isOwnPortalReturn(rpRedirect);
}

function isOwnPortalReturn(rpRedirect: string): boolean {
  try {
    const u = new URL(rpRedirect);
    if (u.protocol !== 'https:') return false;
    if (u.pathname !== '/' && u.pathname !== '') return false;
    if (u.search || u.hash) return false;
    const h = u.hostname.toLowerCase();
    if (h === CONNECT_DOMAIN) return true;
    const suffix = '.' + CONNECT_DOMAIN;
    if (h.endsWith(suffix)) return /^[a-z0-9-]+$/.test(h.slice(0, -suffix.length));
    return false;
  } catch {
    return false;
  }
}

/** Ask demo-a2a (the master holder) for this subject's KMS-custodied SA (spec 235 §5). Derive-only,
 *  bridge-authenticated. Identical to the Google handler — the custodian derives from (iss, sub), so the
 *  YouVersion issuer yields a distinct home from the same person's Google home. */
async function resolveKmsAgent(
  env: Env,
  oidcIss: string,
  oidcSub: string,
  rotation: number,
): Promise<{ ok: true; agentId: CanonicalAgentId } | { ok: false; reason: string }> {
  if (!env.A2A_CUSTODY_URL || !env.A2A_CUSTODY_BRIDGE_SECRET) {
    return { ok: false, reason: 'custody not configured' };
  }
  try {
    const envelope = await signBridgeCall({
      secret: env.A2A_CUSTODY_BRIDGE_SECRET,
      audience: 'custody.google.resolve',
      payload: { iss: oidcIss, sub: oidcSub, rotation },
    });
    const res = await fetch(`${env.A2A_CUSTODY_URL.replace(/\/$/, '')}/custody/oidc/resolve`, {
      method: 'POST',
      headers: envelope.headers,
      body: envelope.body,
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; agentId?: string; error?: string };
    if (!res.ok || !body.ok || !body.agentId) return { ok: false, reason: body.error ?? `resolve HTTP ${res.status}` };
    return { ok: true, agentId: body.agentId as CanonicalAgentId };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'resolve failed' };
  }
}

export const onRequestGet = async ({ request, env }: FnContext): Promise<Response> => {
  if (!env.YOUVERSION_CLIENT_ID || !env.YOUVERSION_REDIRECT_URI) {
    return json({ error: 'YouVersion OIDC not configured.' }, 503);
  }
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!state) return json({ error: 'state required' }, 400);

  // YouVersion's flow hits this redirect_uri TWICE. Auth Call 1 (/authorize) bounces back here with the
  // USER ATTRIBUTES (yvp_id, user_name, user_email, profile_picture) + state and NO code. We then make
  // Auth Call 2 by redirecting the browser to YouVersion's /auth/callback with those attributes (the
  // user's YouVersion session cookie rides, so it can mint the code); it 302s back HERE with ?code, which
  // we exchange in Auth Call 3 (/token) below. We do NOT trust the leg-1 attributes for identity — only
  // the JWKS-verified id_token from /token. So here we just forward them; verify the state stash exists
  // but do NOT consume it (leg 3 still needs the codeVerifier + nonce).
  const yvpId = url.searchParams.get('yvp_id');
  if (!code && yvpId) {
    const exists = await env.AUTH_CODES.get(`oidc:${state}`);
    if (!exists) return json({ error: 'unknown or expired state' }, 400);
    const cb = new URL('https://api.youversion.com/auth/callback');
    cb.searchParams.set('state', state);
    cb.searchParams.set('yvp_id', yvpId);
    cb.searchParams.set('user_name', url.searchParams.get('user_name') ?? '');
    cb.searchParams.set('user_email', url.searchParams.get('user_email') ?? '');
    cb.searchParams.set('profile_picture', url.searchParams.get('profile_picture') ?? '');
    return new Response(null, { status: 302, headers: { location: cb.toString() } });
  }
  if (!code) return json({ error: 'code + state required' }, 400);

  // Spec 445 W7 — a sign-in finishes only in the browser that started it (see the Google callback). Checked before the single-use
  // stash is spent, so a link opened in the wrong browser does not also ruin the sign-in in the right one.
  if (!(await startedInThisBrowser(request, state))) return json({ error: 'sign_in_started_elsewhere', message: 'This sign-in was started in another browser. Please start again here.' }, 403);

  // Auth Call 3 (/token): we now have the code. Spec 445 (connect-auth): the sign-in is bound to ONE server-side
  // attempt — `completeLogin` TAKES the record (an atomic read-and-delete: of two concurrent callbacks exactly one gets
  // it), checks its age, and redeems the code with THAT attempt's PKCE verifier. The relying-site context rides in the
  // same record, so it is read from what was taken, never from a second look-up.
  type Stash = OidcLoginAttemptV1 & { aud: string; rpRedirect?: string; linkToken?: string };
  const held: { stash?: Stash } = {};
  const attempts: OidcLoginAttemptStore = {
    async take(st) {
      if (!env.AUTH_CODES.take) throw new Error('the KV has no atomic take — a single-use login attempt cannot be held');
      const raw = await env.AUTH_CODES.take(`oidc:${st}`);
      if (!raw) return null;
      held.stash = JSON.parse(raw) as Stash;
      return held.stash;
    },
  };

  // Token exchange (PUBLIC PKCE — NO client secret) + id_token verification.
  const result = await completeLogin({
    code,
    returnedState: state,
    attempts,
    clientId: env.YOUVERSION_CLIENT_ID,
  });
  if (!result.ok) return json({ error: `OIDC verification failed: ${result.reason}` }, 401);
  const stash = held.stash;
  if (!stash) return json({ error: 'unknown or expired state' }, 400); // unreachable: an ok result took the record

  const principal: CredentialPrincipal = {
    kind: 'oidc',
    id: oidcFacetId(result.principal.iss, result.principal.sub),
    assurance: 'asserted',
    role: 'login-grade',
  };

  const { signer, jwks } = await getServer(env);
  const iss = resolveOrigin(request, env);

  // ── LINK this YouVersion subject to an EXISTING agent (P0-C) ──
  if (stash.linkToken) {
    const back = (status: string, extra: Record<string, string> = {}): Response => {
      if (!stash.rpRedirect || !redirectAllowed(env.REDIRECT_URI_ALLOWLIST, stash.rpRedirect)) {
        return json({ status, ...extra }, status === 'linked' ? 200 : 400);
      }
      const dest = new URL(stash.rpRedirect);
      dest.searchParams.set('connect_status', status);
      for (const [k, val] of Object.entries(extra)) dest.searchParams.set(k, val);
      return new Response(null, { status: 302, headers: { location: dest.toString() } });
    };
    const keys = await importJwks(jwks);
    const v = await verifySession(stash.linkToken, { keys, expectedIss: iss, expectedAud: stash.aud }, env);
    if (!v.ok) return back('link_failed', { reason: 'invalid session' });
    if (v.session.assurance !== 'onchain-confirmed') {
      return back('link_failed', { reason: 'a custody-grade session is required to link YouVersion' });
    }
    await recordOidcFacet(env.AUTH_CODES, result.principal.iss, result.principal.sub, v.session.sub);
    return back('linked', { email: result.principal.email ?? '' });
  }

  const oidcIss = result.principal.iss;
  const oidcSub = result.principal.sub;
  const custodyAud = env.DEMO_SSO_AUD ?? 'demo-sso';
  // KMS custody for the Personal-Home aud AND registry clients flagged `socialCustody` (spec 294 — e.g.
  // demo-web); other relying-app auds stay login-grade (onboard via the Personal Home, spec 235).
  const custodyEligible = isSocialCustodyAud(stash.aud, custodyAud);
  const rotation = await readRotation(env.AUTH_CODES, oidcIss, oidcSub);
  const derived = custodyEligible
    ? await resolveKmsAgent(env, oidcIss, oidcSub, rotation)
    : ({ ok: false, reason: 'not eligible' } as const);

  if (custodyEligible && !derived.ok) {
    const known = await readOidcFacet(env.AUTH_CODES, oidcIss, oidcSub);
    const refusal = custodyUnavailable(derived.reason, !!known);
    if (refusal) return json(refusal.body, refusal.status);
  }

  let agent: CanonicalAgentId | null = null;
  let custodyGrade = false;

  if (custodyEligible && derived.ok) {
    await recordOidcFacet(env.AUTH_CODES, oidcIss, oidcSub, derived.agentId);
    agent = derived.agentId;
    custodyGrade = true;
    // spec 265 W2 — custody the YouVersion OAuth tokens (KMS-encrypted in demo-a2a, keyed by the person
    // SA) for later user-data reads. Best-effort: never block sign-in on token custody. The token never
    // comes back to the browser or any relying app.
    if (result.tokens.accessToken && env.A2A_CUSTODY_URL && env.A2A_CUSTODY_BRIDGE_SECRET && env.YOUVERSION_CLIENT_ID) {
      try {
        const envelope = await signBridgeCall({
          secret: env.A2A_CUSTODY_BRIDGE_SECRET,
          audience: 'custody.youversion.store',
          payload: {
            iss: oidcIss, sub: oidcSub,
            access_token: result.tokens.accessToken,
            refresh_token: result.tokens.refreshToken,
            expires_in: result.tokens.expiresIn,
            scope: result.tokens.scope,
            appKey: env.YOUVERSION_CLIENT_ID,
          },
        });
        await fetch(`${env.A2A_CUSTODY_URL.replace(/\/$/, '')}/custody/youversion/store-token`, {
          method: 'POST', headers: envelope.headers, body: envelope.body,
        });
      } catch {
        /* best-effort token custody — sign-in proceeds regardless */
      }
    }
  } else {
    agent = await readOidcFacet(env.AUTH_CODES, oidcIss, oidcSub);
    if (!agent) {
      if (stash.rpRedirect && redirectAllowed(env.REDIRECT_URI_ALLOWLIST, stash.rpRedirect)) {
        const dest = new URL(stash.rpRedirect);
        dest.searchParams.set('connect_status', 'bootstrap');
        dest.searchParams.set('via', 'youversion');
        if (result.principal.email) dest.searchParams.set('email', result.principal.email);
        return new Response(null, { status: 302, headers: { location: dest.toString() } });
      }
      return json({ status: 'bootstrap', oidcSubject: principal.id, email: result.principal.email });
    }
  }

  const sessionPrincipal: CredentialPrincipal = custodyGrade
    ? { kind: 'oidc', id: oidcFacetId(oidcIss, oidcSub), assurance: 'onchain-confirmed', role: 'custody-grade' }
    : principal;
  const token = await mintAgentSession(
    {
      sub: agent,
      principal: sessionPrincipal,
      assurance: custodyGrade ? 'onchain-confirmed' : 'asserted',
      // Custody-grade = home-level custody authority → home/custody aud (demo-a2a's /custody gate verifies
      // it). No-op for the Personal-Home aud; admits `socialCustody` clients (spec 294). See google/callback.
      aud: custodyGrade ? custodyAud : stash.aud,
      iss,
      ttlSeconds: HOME_SIGN_IN_TTL,
      ...(custodyGrade ? { rotation } : {}),
    },
    signer,
  );

  const proved = (res: Response): Promise<Response> => withRecognition(res, { request, env }, { sub: agent, principal: sessionPrincipal, assurance: custodyGrade ? 'onchain-confirmed' : 'asserted', ttlSeconds: HOME_SIGN_IN_TTL });

  // §4a / CN-9: stash under a single-use code; deliver the CODE, not the token. `via=youversion` tells
  // the client which credential opened the session (KMS-custodied, like Google).
  const authCode = newAuthCode();
  await env.AUTH_CODES.put(`code:${authCode}`, JSON.stringify({ token, aud: stash.aud }), { expirationTtl: 120 });

  if (stash.rpRedirect) {
    if (!redirectAllowed(env.REDIRECT_URI_ALLOWLIST, stash.rpRedirect)) {
      return json({ error: 'redirect_uri not allowed (CN-1)' }, 400);
    }
    const dest = new URL(stash.rpRedirect);
    dest.searchParams.set('code', authCode);
    dest.searchParams.set('via', 'youversion');
    return proved(new Response(null, { status: 302, headers: { location: dest.toString() } }));
  }
  return proved(json({ status: 'issued', code: authCode, via: 'youversion' }));
};
