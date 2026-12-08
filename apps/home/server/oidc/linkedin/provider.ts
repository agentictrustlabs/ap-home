// Home is the confidential OIDC client for LinkedIn. The wallet receives only the verified member evidence.
import {
  beginLogin,
  completeLogin,
  type OidcProviderConfig,
} from "@agenticprimitives/connect-auth/google";
import { decodeJwt } from "jose";
import type { Env } from "../../_lib/server-broker";

const provider: OidcProviderConfig = {
  issuers: ["https://www.linkedin.com/oauth"],
  authorizationEndpoint: "https://www.linkedin.com/oauth/v2/authorization",
  tokenEndpoint: "https://www.linkedin.com/oauth/v2/accessToken",
  jwksUri: "https://www.linkedin.com/oauth/openid/jwks",
};
const homeCallback = "https://www.faithnet.me/oidc/linkedin/callback";

export function linkedInClient(env: Env) {
  if (env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET)
    return {
      clientId: env.LINKEDIN_CLIENT_ID,
      clientSecret: env.LINKEDIN_CLIENT_SECRET,
    };
}
type Client = NonNullable<ReturnType<typeof linkedInClient>>;

export function beginLinkedIn(client: Client, redirectUri = homeCallback) {
  const login = beginLogin({
    clientId: client.clientId,
    redirectUri,
    config: provider,
    scope: "openid profile",
  });
  // Preserve the state format accepted by already registered wallet callback relays.
  const state = "mowhome-" + Buffer.from(login.state).toString("base64url");
  const url = new URL(login.authUrl);
  url.searchParams.set("state", state);
  return {
    url: url.href,
    state,
    nonce: login.nonce,
    codeVerifier: login.codeVerifier,
    redirectUri,
  };
}

const fetchProvider: typeof fetch = async (input, init) => {
  const response = await fetch(input, {
    ...init,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (input === provider.tokenEndpoint && response.ok) {
    // The shared verifier authenticates the token. Home additionally bounds its age for badge evidence.
    const { id_token } = await response.clone().json();
    const { iat, nbf } = decodeJwt(id_token);
    const now = Math.floor(Date.now() / 1000);
    if (
      typeof iat !== "number" ||
      iat > now ||
      now - iat > 600 ||
      (nbf !== undefined && (typeof nbf !== "number" || nbf > now))
    )
      throw Error(
        "LinkedIn returned a token outside the badge verification window.",
      );
  }
  return response;
};

export async function completeLinkedIn(
  client: Client,
  attempt: {
    state: string;
    nonce: string;
    redirectUri: string;
    codeVerifier: string;
  },
  returnedState: string,
  code: string,
) {
  const identity = await completeLogin({
    ...client,
    config: provider,
    expectedState: attempt.state,
    expectedNonce: attempt.nonce,
    redirectUri: attempt.redirectUri,
    codeVerifier: attempt.codeVerifier,
    returnedState,
    code,
    // Profile-only badges identify the account using LinkedIn's signed issuer and subject.
    requireEmailVerified: false,
    fetchImpl: fetchProvider,
  });
  if (
    !identity.ok ||
    typeof identity.tokens.accessToken !== "string" ||
    !identity.tokens.accessToken
  )
    return null;
  const sub = identity.principal.sub;
  if (typeof sub !== "string" || !sub || sub.length > 255) return null;
  const profile = await fetchProvider("https://api.linkedin.com/v2/userinfo", {
    headers: { authorization: "Bearer " + identity.tokens.accessToken },
  });
  if (!profile.ok) return null;
  const user = await profile.json();
  if (user.sub !== sub) return null;
  return {
    sub,
    name: typeof user.name === "string" ? user.name.trim().slice(0, 300) : "",
  };
}
