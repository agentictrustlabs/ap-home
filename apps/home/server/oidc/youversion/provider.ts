// YouVersion Platform OIDC auth method — a thin binding over the generic OIDC implementation in
// `@agenticprimitives/connect-auth/google` (authorization-code + PKCE/S256 + state + nonce + RS256 id_token verification against the
// provider JWKS). YouVersion differs from Google in three ways, pre-set here so callers can't get them
// wrong: it is a PUBLIC PKCE client (NO client_secret), it does not assert `email_verified`, and its
// multi-leg /authorize→/callback→/token flow does not round-trip the authorize nonce into the id_token.
// The (iss, sub) facet model is identical. Endpoints: developers.youversion.com/sign-in-apis.
//
// Spec 445 W0 (2026-11-10): the nonce check is NOT turned off. Because the id_token cannot carry the
// nonce, the sign-in is bound to THIS login attempt instead by `state` + PKCE (S256) + a single-use,
// short-lived server-side attempt record the consumer stores at `beginLogin` and `take`s here
// (`completeAttemptBoundLogin`). A token whose attempt is unknown, already used or stale is refused; a
// nonce the token does carry must still match.
import {
  beginLogin as beginOidcLogin,
  completeAttemptBoundLogin,
  type OidcProviderConfig,
  oidcFacetId,
  OIDC_LOGIN_ATTEMPT_MAX_AGE_MS,
  type BeginLoginInput,
  type BeginLoginResult,
  type CompleteAttemptBoundLoginInput,
  type CompleteLoginResult,
  type OidcLoginAttemptStore,
  type OidcLoginAttemptV1,
  type OidcPrincipal,
  type OidcTokens,
} from '@agenticprimitives/connect-auth/google';

/** YouVersion Platform OIDC endpoints (developers.youversion.com/sign-in-apis, pinned). A PUBLIC PKCE
 *  client: the token exchange carries NO `client_secret` (pass `clientSecret: undefined` to completeLogin).
 *  YouVersion does not document an `email_verified` claim, so the consumer sets `requireEmailVerified:
 *  false` — the credential is keyed on (iss, sub), never on email, so this does not weaken takeover
 *  resistance. */
const YOUVERSION_OIDC: OidcProviderConfig = {
  // YouVersion's id_token sets `iss` to the TOKEN ENDPOINT URL (observed live), not the base origin the
  // docs state — accept both so we're robust to either.
  issuers: ['https://api.youversion.com/auth/token', 'https://api.youversion.com'],
  authorizationEndpoint: 'https://api.youversion.com/auth/authorize',
  tokenEndpoint: 'https://api.youversion.com/auth/token',
  jwksUri: 'https://api.youversion.com/.well-known/jwks.json',
};

export { oidcFacetId, YOUVERSION_OIDC, OIDC_LOGIN_ATTEMPT_MAX_AGE_MS };
export type { BeginLoginResult, CompleteLoginResult, OidcLoginAttemptStore, OidcLoginAttemptV1, OidcPrincipal, OidcTokens };

/** Start the YouVersion login — forces the YouVersion provider config. Store the returned
 *  `{ state, nonce, codeVerifier }` with the `redirectUri` and `createdAtMs` as an `OidcLoginAttemptV1`
 *  under `state` in a single-use store; `completeLogin` takes it. */
export function beginLogin(input: Omit<BeginLoginInput, 'config'>): BeginLoginResult {
  return beginOidcLogin({ ...input, config: YOUVERSION_OIDC });
}

/** Complete the YouVersion login: public PKCE (no `client_secret`), no `email_verified` requirement, and
 *  the token bound to the single-use attempt record taken under the returned `state` (see file header). */
export function completeLogin(
  input: Omit<CompleteAttemptBoundLoginInput, 'config' | 'clientSecret' | 'requireEmailVerified'>,
): Promise<CompleteLoginResult> {
  return completeAttemptBoundLogin({ ...input, config: YOUVERSION_OIDC, requireEmailVerified: false });
}
