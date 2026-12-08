import { randomBytes, createHash } from "node:crypto";
import { CompactSign, createRemoteJWKSet, jwtVerify } from "jose";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import { keccak256, toBytes, isAddress } from "viem";
import { connectorSession } from "../_lib/connector-session";
import { onRequestGet as relatedOrgs } from "./related-orgs";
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
  binding: string;
  nonce: string;
  redirectUri: string;
};
const readyKey = (f: Pick<Flow, "state" | "person" | "holderOrg">) =>
  ["linkedin:review", f.person, f.holderOrg ?? "personal", f.state].join(":");

export async function startOrReview({
  request,
  env,
}: FnContext): Promise<Response> {
  if (
    new URL(request.url).origin !== home ||
    request.headers.get("origin") !== home
  )
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const who = await connectorSession(env, request);
  if (!who) return response({ error: "Sign in to your FaithNet Home." }, 401);
  const body = await request.json().catch(() => null);
  if (
    !body ||
    !["review", "start"].includes(body.action) ||
    typeof body.state !== "string" ||
    !/^[a-zA-Z0-9-]{32,64}$/.test(body.state) ||
    (body.holderOrg !== undefined &&
      (typeof body.holderOrg !== "string" || !isAddress(body.holderOrg)))
  ) {
    return response({ error: "Invalid Social Account request." }, 400);
  }
  const target = {
    state: body.state as string,
    person: who.person,
    ...(body.holderOrg && {
      holderOrg: body.holderOrg.toLowerCase() as string,
    }),
  };
  if (target.holderOrg) {
    const result = await relatedOrgs({
      env,
      request: new Request(
        home + "/connect/related-orgs?view=governing-organizations",
        { headers: { authorization: "Bearer " + who.token } },
      ),
    });
    const data = await result.json();
    if (
      !result.ok ||
      !data.orgs?.some(
        (o: { orgAgent: string; relationship: string }) =>
          o.orgAgent?.toLowerCase() === target.holderOrg &&
          o.relationship === "steward",
      )
    ) {
      return response({ error: "Select an organization you steward." }, 403);
    }
  }
  if (body.action === "review") {
    const saved = await env.AUTH_CODES.get(readyKey(target));
    return saved
      ? response({ draft: JSON.parse(saved) })
      : response(
          {
            error: "The LinkedIn verification expired. Connect LinkedIn again.",
          },
          410,
        );
  }
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET)
    return response(
      { error: "LinkedIn sign-in has not been configured on FaithNet Home." },
      503,
    );
  const redirectUri = env.LINKEDIN_REDIRECT_URI || callback;
  const state = "mowhome-" + random(),
    cookie = random(),
    nonce = random();
  await env.AUTH_CODES.put(
    "linkedin:flow:" + state,
    JSON.stringify({
      ...target,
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
        holderOrg: flow.holderOrg,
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
    const holder = flow.holderOrg ?? flow.person;
    const draft = {
      type: "SocialAccountCredential",
      statement: flow.holderOrg
        ? "An organization steward connected their LinkedIn member account."
        : "I connected my LinkedIn member account.",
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
        canonicalize({ audience: "myorgwallet-app.workspace", holder, draft }),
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
    await env.AUTH_CODES.put(
      readyKey(flow),
      JSON.stringify({ ...draft, claims: { ...draft.claims, homeProof } }),
      { expirationTtl: ttl },
    );
    return back("ready");
  } catch {
    return back("failed");
  }
}
