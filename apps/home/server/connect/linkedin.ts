import { randomBytes, randomUUID, createHash } from "node:crypto";
import { CompactSign } from "jose";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import { keccak256, toBytes } from "viem";
import { getClient, clientAllowsRedirect } from "../../src/lib/oidc-clients";
import { personFromBearer } from "../_lib/person-bearer";
import { whitelabel as registry } from "../../src/whitelabel/config";
/** MyOrgWallet, and the apps registered to ask at /wallet-record. */
const walletAskers = () => new Set(["myorgwallet", ...registry.relyingApps.filter((a) => a.walletRecordConfig).map((a) => a.client_id)]);
import { connectorSession } from "../_lib/connector-session";
import { getServer, type FnContext } from "../_lib/server-broker";

import {
  linkedInClient,
  beginLinkedIn,
  completeLinkedIn,
} from "../oidc/linkedin/provider";

const home = "https://www.faithnet.me";
const ttl = 600;
type BadgeRequest = {
  state?: unknown;
  holderOrg?: unknown;
  connect?: unknown;
  reuseVerified?: boolean;
  action?: string;
} | null;
type VerifiedMember = { sub: string; name?: string; verifiedAt: string };

function cookieValue(request: Request, name: string) {
  return (request.headers.get("cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
}

// Resume only the registered wallet's site-login, at Home's own authorize page.
function connectReturn(query: unknown) {
  if (typeof query !== "string" || query.length > 2400) return;
  const q = new URLSearchParams(query);
  const client = getClient("myorgwallet");
  if (
    !client ||
    q.get("client_id") !== client.client_id ||
    q.get("delegation_template") !== "site-login" ||
    !clientAllowsRedirect(client, q.get("redirect_uri") ?? "") ||
    q.get("delegate")?.toLowerCase() !== client.delegate.toLowerCase() ||
    !/^[\w-]{43}$/.test(q.get("code_challenge") ?? "") ||
    ![q.get("state"), q.get("nonce")].every(
      (v) => v && /^[\w-]{16,128}$/.test(v),
    )
  )
    return;
  const back = new URL("/", home);
  for (const key of [
    "client_id",
    "redirect_uri",
    "delegation_template",
    "delegate",
    "agent_name",
    "state",
    "nonce",
    "code_challenge",
    "login_hint",
    "prompt",
  ]) {
    const value = q.get(key);
    if (value) back.searchParams.set(key, value);
  }
  if (q.get("mode") === "popup") back.searchParams.set("mode", "popup");
  back.searchParams.set("response_type", "code");
  back.searchParams.set("code_challenge_method", "S256");
  back.searchParams.set("scope", "openid profile agent");
  return back;
}

async function verifiedMember(
  env: FnContext["env"],
  sessionKey: string | undefined,
  person: string,
) {
  if (!sessionKey) return;
  const raw = await env.AUTH_CODES.get(sessionKey);
  if (!raw) return;
  const saved = JSON.parse(raw) as { person: string; member: VerifiedMember };
  const age = Date.now() - Date.parse(saved.member.verifiedAt);
  if (saved.person === person && age >= 0 && age < ttl * 1000)
    return saved.member;
}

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
  oauthState?: string;
  codeVerifier?: string;
  connectReturn?: string;
  sessionKey?: string;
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
    if (who?.via !== "app" || !who.client || !walletAskers().has(who.client))
      return response(
        { error: "Start your LinkedIn badge in MyOrgWallet." },
        403,
      );
    if (!linkedInClient(env)) return unavailable();
    const state = "badge-" + randomUUID();
    await env.AUTH_CODES.put(
      readyKey({ person: who.person, state }),
      pendingBadge,
      { expirationTtl: ttl * 2 },
    );
    return response({ state, person: who.person });
  }
  if (body?.action === "start") return startLinkedIn({ request, env }, body); // Older Home tabs.
  if (body?.action !== "review")
    return response({ error: "Invalid LinkedIn badge action." }, 400);
  const target = await personalBadge({ request, env }, body);
  if (target instanceof Response) return target;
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

async function personalBadge({ request, env }: FnContext, body: BadgeRequest) {
  if (
    new URL(request.url).origin !== home ||
    request.headers.get("origin") !== home
  )
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const who = await connectorSession(env, request);
  if (!who) return response({ error: "Sign in to your FaithNet Home." }, 401);
  if (
    !body ||
    typeof body.state !== "string" ||
    !(
      body.connect !== undefined ? /^[\w-]{16,128}$/ : /^[a-zA-Z0-9-]{32,64}$/
    ).test(body.state) ||
    body.holderOrg !== undefined
  ) {
    return response(
      { error: "Start a personal LinkedIn badge request from MyOrgWallet." },
      400,
    );
  }
  return {
    state: body.state,
    person: who.person,
    sessionKey: who.token ? "linkedin:member:" + digest(who.token) : undefined,
  };
}

export async function startLinkedIn(ctx: FnContext, body: BadgeRequest) {
  const target = await personalBadge(ctx, body);
  if (target instanceof Response) return target;
  const { env } = ctx;
  const resume = connectReturn(body?.connect);
  if (
    body?.connect !== undefined &&
    (!resume || resume.searchParams.get("state") !== target.state)
  )
    return response(
      { error: "Open LinkedIn from your MyOrgWallet Connect request." },
      400,
    );
  const member =
    resume || body?.reuseVerified
      ? await verifiedMember(env, target.sessionKey, target.person)
      : undefined;
  if (body?.action === "status")
    return resume
      ? response({ connected: !!member })
      : response({ error: "Invalid Connect request." }, 400);
  const walletApproved = !resume && target.state.startsWith("badge-");
  if (walletApproved) {
    const saved = await env.AUTH_CODES.get(readyKey(target));
    if (saved && saved !== pendingBadge && body?.reuseVerified)
      return response(JSON.parse(saved));
    if (saved !== pendingBadge)
      return response(
        { error: "Start a new LinkedIn badge in MyOrgWallet." },
        410,
      );
  }
  if (member && resume) return response({ connected: true });
  if (member && body?.reuseVerified && walletApproved) {
    const result = await badgeEvidence(
      env,
      { ...target, walletApproved },
      member,
    );
    if (result) return response(result);
    const saved = await env.AUTH_CODES.get(readyKey(target));
    return saved && saved !== pendingBadge
      ? response(JSON.parse(saved))
      : response({ error: "Reopen your LinkedIn badge request." }, 410);
  }
  const client = linkedInClient(env);
  if (!client) return unavailable();
  const login = beginLinkedIn(client, env.LINKEDIN_REDIRECT_URI);
  const cookie = random();
  await env.AUTH_CODES.put(
    "linkedin:flow:" + login.state,
    JSON.stringify({
      ...target,
      walletApproved,
      ...(resume && { connectReturn: resume.href }),
      redirectUri: login.redirectUri,
      nonce: login.nonce,
      codeVerifier: login.codeVerifier,
      oauthState: login.state,
      binding: digest(cookie),
    } satisfies Flow),
    { expirationTtl: ttl },
  );
  return response({ url: login.url }, 200, {
    "set-cookie":
      cookieName(login.state) +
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
  const cookie = cookieValue(request, name);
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
  function back(outcome?: string) {
    const url = flow.connectReturn
      ? new URL(flow.connectReturn)
      : new URL("/wallet-record?from=myorgwallet", home);
    if (flow.connectReturn) {
      if (outcome) url.searchParams.set("linkedin_outcome", outcome);
    } else {
      url.hash = new URLSearchParams({
        request: JSON.stringify({
          action: "linkedin",
          state: flow.state,
          person: flow.person,
          outcome,
        }),
      }).toString();
    }
    const headers = new Headers({
      location: url.href,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie":
        name + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    });
    return new Response(null, { status: 303, headers });
  }
  if (flow.holderOrg !== undefined) return back("failed");
  if (q.get("error") === "access_denied") return back("cancelled");
  const code = q.get("code");
  const client = linkedInClient(env);
  if (!code || q.get("error") || !client) return back("failed");
  // An in-flight request from before Home used PKCE can resume the same badge with a new authorization.
  if (!flow.oauthState || !flow.codeVerifier) return back();
  try {
    const user = await completeLinkedIn(
      client,
      {
        state: flow.oauthState,
        nonce: flow.nonce,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.codeVerifier,
      },
      state,
      code,
    );
    if (!user) return back("failed");
    const member = { ...user, verifiedAt: new Date().toISOString() };
    if (!flow.connectReturn && !(await badgeEvidence(env, flow, member)))
      return back("failed");
    if (flow.sessionKey) {
      try {
        await env.AUTH_CODES.put(
          flow.sessionKey,
          JSON.stringify({ person: flow.person, member }),
          { expirationTtl: ttl },
        );
      } catch {
        // An already approved badge can still finish from its saved evidence.
        if (flow.connectReturn) return back("failed");
      }
    }
    return back("ready");
  } catch (e) {
    console.warn(
      "LinkedIn callback failed:",
      e instanceof Error ? e.message : "unknown error",
    );
    return back("failed");
  }
}

async function badgeEvidence(
  env: FnContext["env"],
  flow: Pick<Flow, "state" | "person" | "walletApproved">,
  user: VerifiedMember,
) {
  const draft = {
    type: "SocialAccountCredential",
    statement: "I connected my LinkedIn member account.",
    validFrom: user.verifiedAt,
    claims: {
      platform: "LinkedIn",
      providerSubject: user.sub,
      ...(user.name && { accountName: user.name }),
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
  const evidence = {
    draft: { ...draft, claims: { ...draft.claims, homeProof } },
    walletApproved: flow.walletApproved === true,
  };
  const result = JSON.stringify(evidence);
  if (flow.walletApproved) {
    // Exactly one verified callback can fill the personal badge the wallet requested.
    if (
      !(await env.AUTH_CODES.compareAndSet?.(
        readyKey(flow),
        pendingBadge,
        result,
      ))
    )
      return undefined;
  } else {
    await env.AUTH_CODES.put(readyKey(flow), result, { expirationTtl: ttl });
  }
  return evidence;
}
