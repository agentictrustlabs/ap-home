import { randomBytes, randomUUID, createHash } from "node:crypto";
import { CompactSign, createRemoteJWKSet, jwtVerify } from "jose";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import { keccak256, toBytes } from "viem";
import { personFromBearer } from "../_lib/person-bearer";
import { connectorSession } from "../_lib/connector-session";
import { getServer, type FnContext } from "../_lib/server-broker";

const home = "https://www.faithnet.me";
const callback = home + "/oidc/linkedin/callback";
const ttl = 600;
const keys = createRemoteJWKSet(
  new URL("https://www.linkedin.com/oauth/openid/jwks"),
);
const response = (
  value: object,
  status = 200,
  headers: Record<string, string> = {},
) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
const random = () => randomBytes(32).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const cookieName = (state: string) => "__Host-mow-linkedin-" + state;
type Flow = {
  state: string;
  person: string;
  holderOrg?: string;
  walletApproved?: boolean;
  binding: string;
  nonce: string;
  redirectUri: string;
};
const readyKey = (f: Pick<Flow, "state" | "person">) =>
  ["linkedin:review", f.person, "personal", f.state].join(":");

const pendingBadge = "approved";

function unavailable() {
  return response(
    {
      code: "linkedin_unconfigured",
      error:
        "LinkedIn badges are unavailable until the FaithNet Home administrator connects the LinkedIn app.",
    },
    503,
  );
}

export async function startOrReview({
  request,
  env,
}: FnContext): Promise<Response> {
  if (new URL(request.url).origin !== home)
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const body = await request.json().catch(() => null);
  if (body?.action === "prepare") {
    const who = await personFromBearer(request, env, {
      apps: "listed",
      route: "linkedin-badge",
    });
    if (who?.via !== "app" || who.client !== "myorgwallet")
      return response(
        { error: "Start your LinkedIn badge in MyOrgWallet." },
        403,
      );
    if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET)
      return unavailable();
    const state = "badge-" + randomUUID();
    await env.AUTH_CODES.put(
      readyKey({ person: who.person, state }),
      pendingBadge,
      { expirationTtl: ttl * 2 },
    );
    return response({ state, person: who.person });
  }
  if (request.headers.get("origin") !== home)
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const who = await connectorSession(env, request);
  if (!who) return response({ error: "Sign in to your FaithNet Home." }, 401);
  if (
    !body ||
    !["review", "start"].includes(body.action) ||
    typeof body.state !== "string" ||
    !/^[a-zA-Z0-9-]{32,64}$/.test(body.state) ||
    body.holderOrg !== undefined
  ) {
    return response(
      { error: "Start a personal LinkedIn badge request from MyOrgWallet." },
      400,
    );
  }
  const target = {
    state: body.state as string,
    person: who.person,
  };
  if (body.action === "review") {
    const saved = await env.AUTH_CODES.get(readyKey(target));
    if (saved && saved !== pendingBadge) {
      const result = JSON.parse(saved);
      // Existing callbacks stored the draft directly and still require review.
      return response(result.draft ? result : { draft: result });
    }
    return response(
      {
        error: "The LinkedIn verification expired. Connect LinkedIn again.",
      },
      410,
    );
  }
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET)
    return unavailable();
  const walletApproved = target.state.startsWith("badge-");
  if (
    walletApproved &&
    (await env.AUTH_CODES.get(readyKey(target))) !== pendingBadge
  )
    return response(
      { error: "Start a new LinkedIn badge in MyOrgWallet." },
      410,
    );
  const redirectUri = env.LINKEDIN_REDIRECT_URI || callback;
  const state = "mowhome-" + random(),
    cookie = random(),
    nonce = random();
  await env.AUTH_CODES.put(
    "linkedin:flow:" + state,
    JSON.stringify({
      ...target,
      walletApproved,
      redirectUri,
      nonce,
      binding: digest(cookie),
    } satisfies Flow),
    { expirationTtl: ttl },
  );
  const url = new URL("https://www.linkedin.com/oauth/v2/authorization");
  url.search = new URLSearchParams({
    client_id: env.LINKEDIN_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid profile",
    state,
    nonce,
  }).toString();
  return response({ url: url.href }, 200, {
    "set-cookie":
      cookieName(state) +
      "=" +
      cookie +
      "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
  });
}

export async function finishLinkedIn({
  request,
  env,
}: FnContext): Promise<Response> {
  const q = new URL(request.url).searchParams,
    state = q.get("state") ?? "";
  if (
    new URL(request.url).origin !== home ||
    !/^mowhome-[\w-]{43}$/.test(state)
  )
    return response({ error: "Invalid LinkedIn return." }, 400);
  const name = cookieName(state);
  const cookie = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
  const key = "linkedin:flow:" + state,
    raw = await env.AUTH_CODES.get(key);
  if (!raw || !cookie || !env.AUTH_CODES.take)
    return response(
      { error: "This LinkedIn request expired. Reopen it from MyOrgWallet." },
      400,
    );
  const flow: Flow = JSON.parse(raw);
  if (
    digest(cookie) !== flow.binding ||
    (await env.AUTH_CODES.take(key)) !== raw
  )
    return response(
      { error: "This LinkedIn return does not match the request." },
      403,
    );
  function back(outcome: string) {
    const url = new URL("/wallet-record?from=myorgwallet", home);
    url.hash = new URLSearchParams({
      request: JSON.stringify({
        action: "linkedin",
        state: flow.state,
        person: flow.person,
        outcome,
      }),
    }).toString();
    return new Response(null, {
      status: 303,
      headers: {
        location: url.href,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "set-cookie":
          name + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      },
    });
  }
  if (flow.holderOrg !== undefined) return back("failed");
  if (q.get("error") === "access_denied") return back("cancelled");
  const code = q.get("code");
  if (
    !code ||
    q.get("error") ||
    !env.LINKEDIN_CLIENT_ID ||
    !env.LINKEDIN_CLIENT_SECRET
  )
    return back("failed");
  try {
    const opts = {
      redirect: "error" as const,
      cache: "no-store" as const,
      signal: AbortSignal.timeout(10000),
    };
    const exchange = await fetch(
      "https://www.linkedin.com/oauth/v2/accessToken",
      {
        ...opts,
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: flow.redirectUri,
          client_id: env.LINKEDIN_CLIENT_ID,
          client_secret: env.LINKEDIN_CLIENT_SECRET,
        }),
      },
    );
    if (!exchange.ok) return back("failed");
    const tokens = await exchange.json();
    const { payload } = await jwtVerify(tokens.id_token, keys, {
      algorithms: ["RS256"],
      issuer: "https://www.linkedin.com/oauth",
      audience: env.LINKEDIN_CLIENT_ID,
      requiredClaims: ["exp", "iat", "sub", "nonce"],
      maxTokenAge: "10m",
    });
    if (
      payload.nonce !== flow.nonce ||
      typeof payload.sub !== "string" ||
      !payload.sub ||
      payload.sub.length > 255 ||
      (Array.isArray(payload.aud) &&
        payload.aud.length > 1 &&
        payload.azp !== env.LINKEDIN_CLIENT_ID) ||
      (payload.azp !== undefined && payload.azp !== env.LINKEDIN_CLIENT_ID) ||
      typeof tokens.access_token !== "string" ||
      !tokens.access_token
    )
      return back("failed");
    const profile = await fetch("https://api.linkedin.com/v2/userinfo", {
      ...opts,
      headers: { authorization: "Bearer " + tokens.access_token },
    });
    if (!profile.ok) return back("failed");
    const user = await profile.json();
    if (user.sub !== payload.sub) return back("failed");
    const draft = {
      type: "SocialAccountCredential",
      statement: "I connected my LinkedIn member account.",
      validFrom: new Date().toISOString(),
      claims: {
        platform: "LinkedIn",
        providerSubject: user.sub as string,
        ...(typeof user.name === "string" &&
          user.name.trim() && { accountName: user.name.trim().slice(0, 300) }),
        connectedBy: flow.person,
        requestId: flow.state,
        verificationMethod: "OpenIDConnect",
      },
    };
    const proofInput = keccak256(
      toBytes(
        canonicalize({
          audience: "myorgwallet-app.workspace",
          holder: flow.person,
          draft,
        }),
      ),
    );
    const { signer } = await getServer(env);
    const homeProof = await new CompactSign(toBytes(proofInput))
      .setProtectedHeader({
        alg: signer.alg,
        kid: signer.kid,
        typ: "linkedin-account+jws",
      })
      .sign(signer.privateKey);
    const result = JSON.stringify({
      draft: { ...draft, claims: { ...draft.claims, homeProof } },
      walletApproved: flow.walletApproved === true,
    });
    if (flow.walletApproved) {
      // Exactly one verified callback can fill the personal badge the wallet requested.
      if (
        !(await env.AUTH_CODES.compareAndSet?.(
          readyKey(flow),
          pendingBadge,
          result,
        ))
      )
        return back("failed");
    } else {
      await env.AUTH_CODES.put(readyKey(flow), result, { expirationTtl: ttl });
    }
    return back("ready");
  } catch {
    return back("failed");
  }
}
