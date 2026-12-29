// GET /oidc/google/callback?code=...&state=...  (Google's redirect_uri target)
//
// The real OIDC callback: retrieve the stashed PKCE/state context, exchange the
// code for tokens + verify the id_token (connect-auth — RS256/JWKS, alg-pinned,
// email_verified, nonce), then treat the verified (iss, sub) as a LOGIN-GRADE
// credential facet, resolve it to a canonical agent via the directory, issue an
// aud-bound AgentSession, and deliver it via the §4a single-use code.
//
// NOTE: the OIDC subject is keyed on (iss, sub) — never email (CN-3). The agent
// is RESOLVED via the directory; it is not derived from the email.
import { googlePrincipal, personalGoogleReturn, routeGoogleAgent, SETUP } from './personal';
import { holdGoogleSetup } from './setup';
import { privateFailure } from '../../_lib/private-sign-in';
import { HOME_SIGN_IN_TTL } from '../../_lib/session-ttl';
import { completeLogin, oidcFacetId } from '@agenticprimitives/connect-auth/google';
import { newAuthCode, validateRedirectUri, importJwks, mintAgentSession } from '@agenticprimitives/connect';
import { custodyChangeGuard } from '../../_lib/custody-change';
import { verifySession } from '../../_lib/home-session';
import type { CanonicalAgentId, CredentialPrincipal } from '@agenticprimitives/types';
import { recordOidcFacet, readOidcFacet, readRotation, recordEmailOwner } from '../../../src/lib/kv-indexer';
import { resolveKmsAgent } from '../../_lib/kms-resolve';
import { CONNECT_DOMAIN } from '../../../src/lib/domain';
import { isSocialCustodyAud, isAllowedRelyingOrigin } from '../../../src/lib/oidc-clients';
import { startedInThisBrowser, withRecognition } from '../../_lib/recognition';
import { getServer, json, resolveOrigin, type FnContext } from '../../_lib/server-broker';
import { connectorBridge } from '../../connect/connector-calendar';
import { finishGoogleBadge, type GoogleBadgeStash } from '../../connect/account-badge';

/**
 * App-layer (ADR-0021) return-URL policy: in addition to the exact-match
 * REDIRECT_URI_ALLOWLIST (CN-1, the generic broker primitive), trust THIS site's own portal
 * homes — the apex and per-handle `https://<label>.<CONNECT_DOMAIN>/` homes (spec 232) — so
 * Google onboarding works from any of our subdomains without enumerating each. Strict: https
 * only, a SINGLE DNS label (no dots), root path, no query/fragment — the suffix is our own
 * registrable domain, so this is not an open redirect.
 */
// SSO-OIDC-REDIRECT-FAILOPEN-1 / SSO-OIDC-BOOTSTRAP-EMAIL-LEAK-2 (2026-07-05 completeness audit): fail-CLOSED
// redirect validation. Accept a return URL ONLY if it matches the env allowlist, the relying-client
// registry, OR our own portal. An EMPTY REDIRECT_URI_ALLOWLIST must NOT bypass the check — doing so
// 302'd the auth code (issued path) or the victim's verified email (bootstrap path) to any attacker URL.
function redirectAllowed(allowlist: string | undefined, rpRedirect: string, selfOrigin: string): boolean {
  const allow = (allowlist ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return validateRedirectUri(allow, rpRedirect) || isAllowedRelyingOrigin(rpRedirect) || isOwnPortalReturn(rpRedirect, selfOrigin);
}

/** `selfOrigin` is the origin this callback was invoked on: a Home served from a host that is not its CONNECT_DOMAIN
 *  (a Vercel preview, the estate before it has a domain) returns to itself — the same origin is never an open
 *  redirect. Root path only, as for the connect-domain homes. */
function isOwnPortalReturn(rpRedirect: string, selfOrigin: string): boolean {
  try {
    const u = new URL(rpRedirect);
    if (u.protocol !== 'https:') return false;
    if (u.pathname !== '/' && u.pathname !== '') return false;
    if (u.search || u.hash) return false;
    if (u.origin === selfOrigin) return true;
    const h = u.hostname.toLowerCase();
    if (h === CONNECT_DOMAIN) return true;
    const suffix = '.' + CONNECT_DOMAIN;
    if (h.endsWith(suffix)) return /^[a-z0-9-]+$/.test(h.slice(0, -suffix.length));
    return false;
  } catch {
    return false;
  }
}

// The KMS-custody resolve bridge (Google subject → per-subject KMS SA, spec 235 §5) is the shared
// `resolveKmsAgent` in `../../_lib/kms-resolve` — the email-bootstrap path (iss='email') reuses it verbatim.

export const onRequestGet = async ({ request, env }: FnContext): Promise<Response> => {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) {
    return json({ error: 'Google OIDC not configured. See OIDC-SETUP.md.' }, 503);
  }
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const providerError = url.searchParams.get('error');
  if (!state || (!code && !providerError)) return json({ error: 'code + state required' }, 400);

  // Retrieve + consume the stashed PKCE/state context (single-use).
  const stashKey = `oidc:${state}`;
  const stashRaw = await env.AUTH_CODES.get(stashKey);
  if (!stashRaw) return json({ error: 'unknown or expired state' }, 400);
  let stash: {
    /** personal.ts: which of Home's own Google ceremonies this is, and what a setup is bound to. */
    home?: string;
    setup?: string;
    codeVerifier: string;
    nonce: string;
    aud: string;
    rpRedirect?: string;
    reviewMember?: string;
    reviewSearch?: string;
    linkToken?: string;
    /** Spec 400 W4 / 402 W2 — a CONNECTOR authorization for the signed-in person, not a sign-in. */
    purpose?: 'calendar' | 'connector' | 'account-badge';
    connector?: string;
    provider?: string;
    person?: string;
    returnTo?: string;
  };

  try { stash = JSON.parse(stashRaw); } catch { return privateFailure(); }
  if (!stash || typeof stash !== 'object') return privateFailure();
  const personal = 'home' in stash;
  if (personal && !personalGoogleReturn({ request, env }, state, stash)) return privateFailure();

  // A MyOrgWallet Google badge is not a sign-in: it is bound to the Home session and browser that started it.
  if (stash.purpose === 'account-badge') return finishGoogleBadge({ request, env }, stashKey, stashRaw, stash as unknown as GoogleBadgeStash);

  // Spec 445 W7 — A SIGN-IN FINISHES ONLY IN THE BROWSER THAT STARTED IT. `state` is checked against the server's store, so a
  // return link someone prepared for their own account would otherwise sign any browser that opens it in as them. Before the
  // exchange: nothing is asked of the provider for a link that will be refused. (A connector authorization is not a sign-in: it
  // is bound to the person whose Home session started it.)
  if (!personal && !stash.purpose && !(await startedInThisBrowser(request, state))) return json({ error: 'sign_in_started_elsewhere', message: 'This sign-in was started in another browser. Please start again here.' }, 403);

  // Spend the attempt only after the browser binding checked out. Production KV takes it atomically.
  if (env.AUTH_CODES.take) {
    if (await env.AUTH_CODES.take(stashKey) !== stashRaw) return json({ error: 'unknown or expired state' }, 400);
  } else {
    await env.AUTH_CODES.delete(stashKey);
  }

  const returnToReview = stash.reviewSearch?.startsWith('?') && stash.reviewMember
    ? new URL('/' + stash.reviewSearch, resolveOrigin(request, env)).href : null;
  const needsAccount = (location: string) => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } });
  if (!code || providerError) return returnToReview ? needsAccount(returnToReview) : json({ error: 'Google sign-in was not completed.' }, 400);

  // Token exchange (client_secret server-side) + id_token verification.
  const result = await completeLogin({
    code,
    returnedState: state,
    expectedState: state,
    expectedNonce: stash.nonce,
    codeVerifier: stash.codeVerifier,
    redirectUri: env.GOOGLE_REDIRECT_URI,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
  });
  if (!result.ok && returnToReview) return needsAccount(returnToReview);
  if (!result.ok && personal) return privateFailure();
  if (!result.ok) return json({ error: `OIDC verification failed: ${result.reason}` }, 401);

  // Spec 400 W4 — a connector: the person is the one whose Home session started it (never derived from (iss,sub));
  // the tokens go to the agent runtime over the custody bridge and are kept under HER SA; the Home keeps none of it.
  if ((stash.purpose === 'calendar' || stash.purpose === 'connector') && stash.person) {
    const connector = stash.connector ?? 'calendar';
    const provider = stash.provider ?? 'google-calendar';
    const tokens = (result as { tokens?: { accessToken: string | null; refreshToken: string | null; expiresIn: number | null; scope: string | null } }).tokens;
    const back = new URL(stash.returnTo ?? '/apps', resolveOrigin(request, env));
    if (!tokens?.accessToken) { back.searchParams.set('connector', connector); back.searchParams.set('error', 'no_token'); return Response.redirect(back.toString(), 302); }
    const r = await connectorBridge(env, 'custody.connector.store', { person: stash.person, provider, access_token: tokens.accessToken, refresh_token: tokens.refreshToken, expires_in: tokens.expiresIn, scope: tokens.scope, account: result.principal.email ?? '' });
    back.searchParams.set('connector', connector);
    if (r.status !== 200) back.searchParams.set('error', String((r.body as { error?: string } | null)?.error ?? `HTTP ${r.status}`));
    else back.searchParams.set('connected', '1');
    return Response.redirect(back.toString(), 302);
  }

  const principal: CredentialPrincipal = {
    kind: 'oidc',
    id: oidcFacetId(result.principal.iss, result.principal.sub),
    assurance: 'asserted',
    role: 'login-grade',
  };

  // SEC-024: gate iss through the Host allowlist (the broker NEVER signs sessions with
  // a foreign Host — even on the Google callback path).
  const iss = resolveOrigin(request, env);

  // ── LINK this Google subject to an EXISTING agent (P0-C) ────────────
  // Authorized by a custody-grade AgentSession of that agent (stash.linkToken).
  // Records (iss,sub)->agent in the indexer; issues no session. Redirects back.
  if (stash.linkToken) {
    const back = (status: string, extra: Record<string, string> = {}): Response => {
      if (!stash.rpRedirect) return json({ status, ...extra }, status === 'linked' ? 200 : 400);
      const dest = new URL(stash.rpRedirect);
      dest.searchParams.set('connect_status', status);
      for (const [k, val] of Object.entries(extra)) dest.searchParams.set(k, val);
      return new Response(null, { status: 302, headers: { location: dest.toString() } });
    };
    const { jwks } = await getServer(env);
    const keys = await importJwks(jwks);
    const v = await verifySession(stash.linkToken, { keys, expectedIss: iss, expectedAud: stash.aud }, env.AUTH_CODES);
    if (!v.ok) return back('link_failed', { reason: 'invalid session' });
    if (v.session.assurance !== 'onchain-confirmed') {
      return back('link_failed', { reason: 'a custody-grade session is required to link Google' });
    }
    const refused = await custodyChangeGuard(env, v.session.sub);
    if (refused) return back('link_failed', {
      reason: refused.status === 503 ? 'account could not be checked' : 'a current deployed account is required',
    });
    await recordOidcFacet(env.AUTH_CODES, result.principal.iss, result.principal.sub, v.session.sub);
    if (result.principal.email) await recordEmailOwner(env.AUTH_CODES, result.principal.email, v.session.sub);
    return back('linked', { email: result.principal.email ?? '' });
  }

  // OIDC LOGIN: resolve the (iss,sub)->agent facet from the indexer (recorded at
  // link-time P0-C, or at KMS-custody bootstrap below). OIDC has no on-chain presence,
  // so it does NOT go through the directory's on-chain confirmCandidates.
  if (env.PRIVATE_AGENT_GATE && !googlePrincipal(result.principal)) return privateFailure();
  const oidcIss = result.principal.iss;
  const oidcSub = result.principal.sub;
  if (returnToReview) {
    const known = await readOidcFacet(env.AUTH_CODES, oidcIss, oidcSub);
    if (known?.split(':').pop()?.toLowerCase() !== stash.reviewMember) return needsAccount(returnToReview);
  }
  const custodyAud = env.DEMO_SSO_AUD ?? 'demo-sso';
  // Google × KMS custody is offered for the Personal-Home aud AND for clients explicitly flagged
  // `socialCustody` in the registry (spec 294 — self-contained demos like demo-web that bootstrap their own
  // SA). Other relying-app auds stay login-grade — their members onboard via the Personal Home (spec 235).
  const custodyEligible = isSocialCustodyAud(stash.aud, custodyAud);
  // Per-subject rotation (spec 235 §5b): which KMS home this Google account opens now. demo-a2a
  // derives `SA(iss,sub,rotation)` deterministically — derive-only here, no on-chain effect.
  const rotation = await readRotation(env.AUTH_CODES, oidcIss, oidcSub);
  let derived = custodyEligible
    ? await resolveKmsAgent(env, oidcIss, oidcSub, rotation)
    : ({ ok: false, reason: 'not eligible' } as const);

  // REFUSE TO DEMOTE A RETURNING CUSTODY-GRADE MEMBER (mirrors email-verify / phone-verify).
  //
  // Without this, a resolve failure fell straight through to the login-grade branch below, which reads
  // the (iss,sub) facet and signs the member in to their OWN home — looking entirely normal — while every
  // later custody operation 403s at demo-a2a's gate. The member is then told to "sign out and sign in
  // again with the method that secures your account", which is advice that cannot work: the method they
  // used IS that method, and signing in again reruns the same failing resolve. Their vault, their agent
  // card, their whole home reads as broken for a reason nothing on screen names.
  //
  // Two failures matter and they are different. `custody_root_changed` means the derivation root moved,
  // so this subject now derives a DIFFERENT, empty Smart Agent — a configuration fault that no amount of
  // retrying fixes and that must never be papered over by signing them into a lesser session. Anything
  // else is likely transient, so retry once and then refuse rather than demote.
  if (custodyEligible && !derived.ok) {
    const rootChanged = /custody_root_changed/i.test(derived.reason);
    if (!rootChanged) derived = await resolveKmsAgent(env, oidcIss, oidcSub, rotation); // one retry
    if (!derived.ok) {
      if (returnToReview) return needsAccount(returnToReview);
      if (env.PRIVATE_AGENT_GATE) return privateFailure();
      const known = await readOidcFacet(env.AUTH_CODES, oidcIss, oidcSub);
      if (known) {
        return json({
          error: rootChanged ? 'custody_root_changed' : 'custody_unavailable',
          detail: rootChanged
            ? 'This account\u2019s custody-derivation root changed, so it now derives a different Smart Agent. '
              + 'Signing in again cannot fix it \u2014 the custody service must be pointed back at the original root.'
            : 'The custody service is temporarily unavailable. Try again in a moment.',
        }, rootChanged ? 409 : 503);
      }
    }
  }

  // A silent check can only restore the already-linked, currently derived custodian.
  // Leave all credential links, sessions and org records alone on an account mismatch.
  if (returnToReview && (!derived.ok || derived.agentId.split(':').pop()?.toLowerCase() !== stash.reviewMember)) return needsAccount(returnToReview);

  let agent: CanonicalAgentId | null = null;
  let custodyGrade = false;

  if (custodyEligible && derived.ok) {
    if (personal && stash.home === SETUP) return holdGoogleSetup({ request, env }, derived.agentId,
      { sub: oidcSub, email: result.principal.email, rotation, state, setup: stash.setup! });
    if (env.PRIVATE_AGENT_GATE) {
      const answer = await routeGoogleAgent({ request, env }, derived.agentId,
        personal ? { state, sub: oidcSub, rotation } : undefined);
      if (answer) return returnToReview ? needsAccount(returnToReview) : answer;
    }
    // Personal-Home Google = the KMS-custodied home at the CURRENT rotation. Record/refresh the
    // facet to it (idempotent; after a rotation bump the old facet is stale → this points at the
    // new home). Custody-grade: C_sub is a real on-chain custodian (demo-a2a's gate re-verifies).
    await recordOidcFacet(env.AUTH_CODES, oidcIss, oidcSub, derived.agentId);
    agent = derived.agentId;
    custodyGrade = true;
  } else {
    if (personal) return privateFailure();
    // Relying-app (login-grade) path, OR custody unconfigured/unreachable: resolve the existing
    // (iss,sub)->agent facet (passkey/wallet-linked or a prior KMS home). Login-grade; bootstrap
    // notice if there's no linked agent yet.
    agent = await readOidcFacet(env.AUTH_CODES, oidcIss, oidcSub);
    if (agent && env.PRIVATE_AGENT_GATE) {
      const answer = await routeGoogleAgent({ request, env }, agent);
      if (answer) return answer;
    }
    if (!agent) {
      // Only 302 the email-carrying bootstrap notice to a VALIDATED redirect (fail-closed); otherwise
      // return the bootstrap status inline without leaking the email to an unvalidated URL.
      if (stash.rpRedirect && redirectAllowed(env.REDIRECT_URI_ALLOWLIST, stash.rpRedirect, url.origin)) {
        const dest = new URL(stash.rpRedirect);
        dest.searchParams.set('connect_status', 'bootstrap');
        dest.searchParams.set('via', 'google');
        if (result.principal.email) dest.searchParams.set('email', result.principal.email);
        return new Response(null, { status: 302, headers: { location: dest.toString() } });
      }
      return json({ status: 'bootstrap', oidcSubject: principal.id, email: result.principal.email });
    }
  }

  // Google only answers with an address it verified (connect-auth refuses `email_verified !== true`): the person can be
  // found by it, so a friend who invited that address reaches them.
  if (agent && result.principal.email) await recordEmailOwner(env.AUTH_CODES, result.principal.email, agent);

  // Mint the session. Custody-grade (onchain-confirmed) for a KMS-custodied SA;
  // login-grade (asserted) otherwise (ADR-0017 / spec 227 §5).
  const sessionPrincipal: CredentialPrincipal = custodyGrade
    ? { kind: 'oidc', id: oidcFacetId(oidcIss, oidcSub), assurance: 'onchain-confirmed', role: 'custody-grade' }
    : principal;
  const { signer } = await getServer(env);
  const token = await mintAgentSession(
    {
      sub: agent,
      principal: sessionPrincipal,
      assurance: custodyGrade ? 'onchain-confirmed' : 'asserted',
      // A custody-grade session is HOME-level custody authority (the KMS custodian = the person's home
      // identity), so it carries the home/custody aud — which demo-a2a's `/custody/*` gate verifies
      // (expectedAud = DEMO_SSO_AUD). For the Personal Home aud this is a no-op; for a `socialCustody`
      // client (spec 294, e.g. demo-web) it lets the SAME custody gate accept the session. Login-grade
      // sessions stay bound to the requesting relying-app aud.
      aud: custodyGrade ? custodyAud : stash.aud,
      iss,
      ttlSeconds: HOME_SIGN_IN_TTL,
      // Carry the rotation so demo-a2a's gate derives the matching per-subject key (spec 235 §5b).
      ...(custodyGrade ? { rotation } : {}),
    },
    signer,
  );

  const proved = (res: Response): Promise<Response> => withRecognition(res, { request, env }, { sub: agent, principal: sessionPrincipal, assurance: custodyGrade ? 'onchain-confirmed' : 'asserted', ttlSeconds: HOME_SIGN_IN_TTL });

  // §4a / CN-9: stash under a single-use code; deliver the CODE, not the token. The code-exchange aud is
  // the REQUESTING client (stash.aud) — distinct from the session's internal (home) aud for custody clients.
  const authCode = newAuthCode();
  await env.AUTH_CODES.put(`code:${authCode}`, JSON.stringify({ token, aud: stash.aud }), { expirationTtl: 120 });

  if (stash.rpRedirect) {
    // SSO-OIDC-REDIRECT-FAILOPEN-1: fail-closed — an empty allowlist no longer bypasses the check.
    if (!redirectAllowed(env.REDIRECT_URI_ALLOWLIST, stash.rpRedirect, url.origin)) {
      return json({ error: 'redirect_uri not allowed (CN-1)' }, 400);
    }
    const dest = new URL(stash.rpRedirect);
    dest.searchParams.set('code', authCode);
    return proved(new Response(null, { status: 302, headers: { location: dest.toString() } }));
  }
  return proved(json({ status: 'issued', code: authCode }));
};
