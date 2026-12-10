// Personal account badges for MyOrgWallet: Google and email. Home verifies the account, signs the evidence for the
// MyOrgWallet workspace, and the existing wallet-record issuance saves the credential in the individual's vault.
// The wallet prepares a badge with its app token (through the MyOrgWallet workspace agent). Google is verified in a
// Home session through Google sign-in; an email address is entered in MyOrgWallet, which relays the address and the
// code with the same app token. Either way the person then approves the signed draft on Home's wallet-record page.
// An organization's contact address works the same way with `holderOrg`: Home signs the verified address for that
// organization (its own proof type) and returns the draft, which a steward then issues into the organization's
// vault through the ordinary wallet-record issuance, where the organization itself signs the approval.
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { CompactSign } from "jose";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import {
  beginLogin,
  completeLogin,
} from "@agenticprimitives/connect-auth/google";
import { keccak256, toBytes } from "viem";
import { personFromBearer } from "../_lib/person-bearer";
import { connectorSession } from "../_lib/connector-session";
import { getServer, type FnContext } from "../_lib/server-broker";
import { sendEmail, emailSendingEnabled } from "../_lib/email-sender";
import { admitOtpTry, clearOtpTries } from "../_lib/otp-attempts";
import {
  TOO_MANY,
  checkThenCount,
  countSignin,
} from "../_lib/signin-limits";
import { whitelabel } from "../../src/whitelabel/config";
import { importJwks } from "@agenticprimitives/connect";
import { verifySession } from "../_lib/home-session";
import { ownIssuer } from "../_lib/server-broker";
import { emailHash, phoneHash } from "../../src/lib/kv-indexer";
import { normalizeE164, sendPhoneVerification, checkPhoneVerification, sendSms, smsVerifyEnabled, smsMessagingEnabled, type TwilioEnv } from "../_lib/sms-sender";

export type BadgeProvider = "google" | "email" | "phone";
const home = "https://www.faithnet.me";
const ttl = 600;
const pendingBadge = "approved";
const label = { google: "Google", email: "email", phone: "phone" } as const;
const proofType = {
  google: "google-account+jws",
  email: "email-address+jws",
  // Only for the number a phone session was opened with (the sign-in badge below).
  phone: "phone-number+jws",
} as const;
const orgEmailProof = "org-email-address+jws";
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_ATTEMPTS = 5;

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
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const readyKey = (
  provider: BadgeProvider,
  person: string,
  state: string,
) => [provider + "-badge", "review", person, "personal", state].join(":");
const codeKey = (person: string, state: string) =>
  ["email-badge", "code", person, state].join(":");
export const googleCookie = (oauthState: string) =>
  "__Host-mow-google-badge-" + oauthState;

type Body = {
  provider?: unknown;
  action?: unknown;
  state?: unknown;
  email?: unknown;
  code?: unknown;
  phone?: unknown;
  holderOrg?: unknown;
} | null;

/** The Google stash written at start and read by the shared Google callback (purpose `account-badge`). */
export type GoogleBadgeStash = {
  codeVerifier: string;
  nonce: string;
  aud: string;
  purpose: "account-badge";
  person: string;
  badgeState: string;
  binding: string;
};

function googleClient(env: FnContext["env"]) {
  if (
    env.GOOGLE_CLIENT_ID &&
    env.GOOGLE_CLIENT_SECRET &&
    env.GOOGLE_REDIRECT_URI
  )
    return {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      redirectUri: env.GOOGLE_REDIRECT_URI,
    };
}

export async function accountBadge(ctx: FnContext): Promise<Response> {
  const { request, env } = ctx;
  if (new URL(request.url).origin !== home)
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const body: Body = await request.json().catch(() => null);
  const provider = body?.provider;
  if (provider === "signin") return signInBadge(ctx, body);
  if (provider === "phone") {
    // A phone badge: Home texts a code to the number and signs it once the code matches. (The number a phone session
    // was opened with needs no code: that is the sign-in badge.) The app that asks relays the number and the code.
    if (body?.action === "prepare" || body?.action === "confirm") {
      const who = await walletPerson(ctx, "phone");
      if (who instanceof Response) return who;
      if (body.action === "prepare") return preparePhone(env, who.person, body.phone);
      if (typeof body.state !== "string" || !/^badge-[0-9a-f-]{36}$/.test(body.state))
        return response({ error: "Start a new phone badge." }, 400);
      return confirmPhone(env, { state: body.state, person: who.person }, body.code);
    }
    const target = await personalBadge(ctx, body, "phone");
    if (target instanceof Response) return target;
    return body?.action === "review" ? review(env, "phone", target) : response({ error: "Invalid badge action." }, 400);
  }
  if (provider !== "google" && provider !== "email")
    return response({ error: "Choose Google or email." }, 400);
  if (body?.action === "prepare") return prepare(ctx, provider, body);
  if (provider === "email" && body?.action === "confirm") {
    const who = await walletPerson(ctx, provider);
    if (who instanceof Response) return who;
    if (typeof body.state !== "string" || !/^badge-[0-9a-f-]{36}$/.test(body.state))
      return response({ error: "Start a new email badge in MyOrgWallet." }, 400);
    return verifyCode(env, { state: body.state, person: who.person }, body.code);
  }
  const target = await personalBadge(ctx, body, provider);
  if (target instanceof Response) return target;
  if (body?.action === "review") return review(env, provider, target);
  if (provider === "google" && body?.action === "start")
    return startGoogle(env, target);
  return response({ error: "Invalid badge action." }, 400);
}

/** The person behind a MyOrgWallet app token (the wallet calls through its workspace agent). */
async function walletPerson({ request, env }: FnContext, provider: BadgeProvider) {
  const who = await personFromBearer(request, env, {
    apps: "listed",
    route: "account-badge",
  });
  // MyOrgWallet, or another app registered to ask at /wallet-record (Salt Exchange).
  if (who?.via !== "app" || !who.client || !askers().has(who.client))
    return response(
      { error: `Start your ${label[provider]} badge in MyOrgWallet.` },
      403,
    );
  return who;
}

async function prepare(ctx: FnContext, provider: BadgeProvider, body: Body) {
  const { env } = ctx;
  const who = await walletPerson(ctx, provider);
  if (who instanceof Response) return who;
  const email =
    typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (provider === "email" && (!EMAIL_RE.test(email) || email.length > 254))
    return response({ error: "Enter a valid email address." }, 400);
  const holderOrg =
    typeof body?.holderOrg === "string" ? body.holderOrg.toLowerCase() : undefined;
  if (
    body?.holderOrg !== undefined &&
    (provider !== "email" || who.client !== "myorgwallet" || !holderOrg || !ADDRESS_RE.test(holderOrg) || holderOrg === who.person)
  )
    return response({ error: "Choose an organization for its email badge." }, 400);
  if (provider === "google" && !googleClient(env))
    return response(
      { code: "google_unconfigured", error: "Google badges are unavailable." },
      503,
    );
  const state = "badge-" + randomUUID();
  await env.AUTH_CODES.put(
    readyKey(provider, who.person, state),
    pendingBadge,
    {
      expirationTtl: ttl * 2,
    },
  );
  if (provider === "email") {
    const sent = await sendCode(ctx, { state, person: who.person }, email, holderOrg);
    if (!sent.ok) return sent.response;
    return response({ state, person: who.person, ...sent.result });
  }
  return response({ state, person: who.person });
}

async function personalBadge(
  { request, env }: FnContext,
  body: Body,
  provider: BadgeProvider,
) {
  if (request.headers.get("origin") !== home)
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const who = await connectorSession(env, request);
  if (!who) return response({ error: "Sign in to your FaithNet Home." }, 401);
  if (
    typeof body?.state !== "string" ||
    !/^badge-[0-9a-f-]{36}$/.test(body.state) ||
    body.holderOrg !== undefined
  )
    return response(
      {
        error: `Start a personal ${label[provider]} badge request from MyOrgWallet.`,
      },
      400,
    );
  return { state: body.state, person: who.person };
}

type Target = { state: string; person: string };

// THE BADGE FOR HOW A PERSON SIGNED IN. Home verified an email address or a Google account when it opened this
// session, so it signs that as evidence without asking again. An app registered to ask at /wallet-record prepares the
// request with the person's sign-in for that app; the person's own Home session then says which it is:
//   an email-code session   → an Email badge for that address (the address is given, and must hash to the session's)
//   a Google session        → a Google account badge for that Google subject
//   a phone-code session    → a Phone badge for that number (given, and must hash to the session's)
// Any other session (a passkey, a phone) has nothing of this kind to vouch for and is told so.
const GOOGLE_ISS = "https://accounts.google.com#";
const askers = () => new Set(["myorgwallet", ...whitelabel.relyingApps.filter((a) => a.walletRecordConfig).map((a) => a.client_id)]);
async function signInBadge(ctx: FnContext, body: Body): Promise<Response> {
  const { request, env } = ctx;
  if (body?.action === "prepare") {
    const who = await personFromBearer(request, env, { apps: "listed", route: "account-badge" });
    if (who?.via !== "app" || !who.client || !askers().has(who.client))
      return response({ error: "This app cannot ask for a sign-in badge." }, 403);
    const state = "badge-" + randomUUID();
    // Either kind may follow; the session decides which. Both wait under the one request.
    await Promise.all((["email", "google", "phone"] as const).map((p) =>
      env.AUTH_CODES.put(readyKey(p, who.person, state), pendingBadge, { expirationTtl: ttl * 2 })));
    return response({ state, person: who.person });
  }
  if (body?.action !== "resolve") return response({ error: "Invalid badge action." }, 400);
  if (request.headers.get("origin") !== home)
    return response({ error: "Open the request at FaithNet Home." }, 403);
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const { jwks } = await getServer(env);
  const v = token
    ? await verifySession(token, { keys: await importJwks(jwks), expectedAud: env.DEMO_SSO_AUD ?? "demo-sso", expectedIss: ownIssuer(request, env) }, env.AUTH_CODES)
    : null;
  const person = v?.ok ? v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0]?.toLowerCase() : undefined;
  if (!v?.ok || !person) return response({ error: "Sign in to your FaithNet Home." }, 401);
  if (typeof body.state !== "string" || !/^badge-[0-9a-f-]{36}$/.test(body.state))
    return response({ error: "Start the badge again from the app that asked." }, 400);
  const t = { state: body.state, person };
  const { kind, id } = v.session.principal ?? { kind: "", id: "" };
  const emailSession = kind === "email" ? id : kind === "oidc" && id.startsWith("email#") ? id.slice(6) : "";
  if (emailSession) {
    if (!(await stillPending(env, "email", t))) return review(env, "email", t).then((r) => (r.ok ? response({ badge: "email" }) : expired("email")));
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!EMAIL_RE.test(email) || email.length > 254 || (await emailHash(email)) !== emailSession)
      return response({ need: "email", error: email ? "That is not the address you signed in with." : "Enter the address you signed in with." }, email ? 409 : 200);
    const saved = await saveEvidence(env, "email", person, t.state, {
      type: "EmailCredential",
      statement: "I verified my email address.",
      claims: { email, verificationMethod: "EmailOneTimeCode" },
    });
    return saved ? response({ badge: "email" }) : expired("email");
  }
  if (kind === "oidc" && id.startsWith(GOOGLE_ISS) && id.length > GOOGLE_ISS.length && id.length < 300) {
    if (!(await stillPending(env, "google", t))) return review(env, "google", t).then((r) => (r.ok ? response({ badge: "google" }) : expired("google")));
    const saved = await saveEvidence(env, "google", person, t.state, {
      type: "SocialAccountCredential",
      statement: "I connected my Google account.",
      claims: { platform: "Google", providerSubject: id.slice(GOOGLE_ISS.length), verificationMethod: "OpenIDConnect" },
    });
    return saved ? response({ badge: "google" }) : expired("google");
  }
  const phoneSession = kind === "phone" ? id : kind === "oidc" && id.startsWith("phone#") ? id.slice(6) : "";
  if (phoneSession) {
    if (!(await stillPending(env, "phone", t))) return review(env, "phone", t).then((r) => (r.ok ? response({ badge: "phone" }) : expired("phone")));
    const phone = typeof body.phone === "string" ? normalizeE164(body.phone) ?? "" : "";
    if (!phone || (await phoneHash(phone)) !== phoneSession)
      return response({ need: "phone", error: phone ? "That is not the number you signed in with." : "Enter the phone number you signed in with." }, phone ? 409 : 200);
    const saved = await saveEvidence(env, "phone", person, t.state, {
      type: "PhoneCredential",
      statement: "I verified my phone number.",
      claims: { phone, verificationMethod: "SmsOneTimeCode" },
    });
    return saved ? response({ badge: "phone" }) : expired("phone");
  }
  return response({ code: "no_verified_sign_in", error: "Sign in to FaithNet Home with your email address, your phone or Google to get this badge. This session used none of them." }, 409);
}

async function stillPending(
  env: FnContext["env"],
  provider: BadgeProvider,
  t: Target,
) {
  return (
    (await env.AUTH_CODES.get(readyKey(provider, t.person, t.state))) ===
    pendingBadge
  );
}
const expired = (provider: BadgeProvider) =>
  response(
    { error: `Start a new ${label[provider]} badge in MyOrgWallet.` },
    410,
  );

async function review(
  env: FnContext["env"],
  provider: BadgeProvider,
  t: Target,
) {
  const saved = await env.AUTH_CODES.get(readyKey(provider, t.person, t.state));
  if (!saved || saved === pendingBadge)
    return response(
      {
        error: `The ${label[provider]} verification expired. Verify it again.`,
      },
      410,
    );
  return response(JSON.parse(saved));
}

async function startGoogle(env: FnContext["env"], t: Target) {
  const client = googleClient(env);
  if (!client)
    return response(
      { code: "google_unconfigured", error: "Google badges are unavailable." },
      503,
    );
  if (!(await stillPending(env, "google", t))) return expired("google");
  const login = beginLogin({
    clientId: client.clientId,
    redirectUri: client.redirectUri,
    scope: "openid email profile",
  });
  const cookie = randomBytes(32).toString("base64url");
  await env.AUTH_CODES.put(
    `oidc:${login.state}`,
    JSON.stringify({
      codeVerifier: login.codeVerifier,
      nonce: login.nonce,
      aud: env.DEMO_SSO_AUD ?? "demo-sso",
      purpose: "account-badge",
      person: t.person,
      badgeState: t.state,
      binding: digest(cookie),
    } satisfies GoogleBadgeStash),
    { expirationTtl: ttl },
  );
  return response({ url: login.authUrl }, 200, {
    "set-cookie":
      googleCookie(login.state) +
      "=" +
      cookie +
      "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
  });
}

/** Called by `/oidc/google/callback` for a stash with `purpose: 'account-badge'`, before the stash is spent. */
export async function finishGoogleBadge(
  { request, env }: FnContext,
  stashKey: string,
  stashRaw: string,
  stash: GoogleBadgeStash,
): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const oauthState = q.get("state") ?? "";
  const name = googleCookie(oauthState);
  const cookie = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
  if (
    !cookie ||
    digest(cookie) !== stash.binding ||
    !env.AUTH_CODES.take ||
    (await env.AUTH_CODES.take(stashKey)) !== stashRaw
  )
    return response(
      { error: "This Google return does not match the request." },
      403,
    );
  const back = (outcome?: string) =>
    returnToWalletRecord("google", stash.badgeState, stash.person, outcome, {
      "set-cookie":
        name + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    });
  if (q.get("error") === "access_denied") return back("cancelled");
  const client = googleClient(env);
  const code = q.get("code");
  if (!client || !code || q.get("error")) return back("failed");
  try {
    const result = await completeLogin({
      code,
      returnedState: oauthState,
      expectedState: oauthState,
      expectedNonce: stash.nonce,
      codeVerifier: stash.codeVerifier,
      redirectUri: client.redirectUri,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
    });
    if (!result.ok) {
      console.warn("Google badge verification failed:", result.reason);
      return back("failed");
    }
    const { sub, name: accountName } = result.principal;
    if (typeof sub !== "string" || !sub || sub.length > 255)
      return back("failed");
    const saved = await saveEvidence(
      env,
      "google",
      stash.person,
      stash.badgeState,
      {
        type: "SocialAccountCredential",
        statement: "I connected my Google account.",
        claims: {
          platform: "Google",
          providerSubject: sub,
          ...(typeof accountName === "string" &&
            accountName.trim() && {
              accountName: accountName.trim().slice(0, 300),
            }),
          verificationMethod: "OpenIDConnect",
        },
      },
    );
    return back(saved ? "ready" : "failed");
  } catch (e) {
    console.warn(
      "Google badge callback failed:",
      e instanceof Error ? e.message : "unknown error",
    );
    return back("failed");
  }
}

function returnToWalletRecord(
  action: BadgeProvider,
  state: string,
  person: string,
  outcome?: string,
  headers: Record<string, string> = {},
) {
  const url = new URL("/wallet-record?from=myorgwallet", home);
  url.hash = new URLSearchParams({
    request: JSON.stringify({ action, state, person, outcome }),
  }).toString();
  return new Response(null, {
    status: 303,
    headers: {
      location: url.href,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}

const phoneKey = (person: string, state: string) => ["phone-badge", "code", person, state].join(":");
const smsEnv = (env: FnContext["env"]) => env as unknown as TwilioEnv;
async function preparePhone(env: FnContext["env"], person: string, raw: unknown) {
  const phone = typeof raw === "string" ? normalizeE164(raw) : null;
  if (!phone)
    return response({ error: "Enter a phone number. A US number like 303 555 1234 works, or start with + and your country code." }, 400);
  const managed = smsVerifyEnabled(smsEnv(env));
  if (!managed && !smsMessagingEnabled(smsEnv(env)))
    return response({ code: "sms_not_configured", error: "FaithNet Home cannot send text messages yet, so a phone badge is not available." }, 503);
  const hash = await phoneHash(phone);
  // The same limits as Home's sign-in codes, counted for the person who asks and for the number.
  const over = await checkThenCount(env.AUTH_CODES, env as unknown as Record<string, unknown>, [
    ["sendPerIpHour", "person:" + person],
    ["sendPerAddressHour", hash],
    ["sendPerAddressDay", hash],
    ["sendTotalDay", "all"],
  ]);
  if (over) return response({ error: TOO_MANY, reason: "rate_limited" }, 429);
  const state = "badge-" + randomUUID();
  const key = phoneKey(person, state);
  // Twilio Verify keeps the code itself; otherwise Home makes one and texts it.
  const code = managed ? undefined : (crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).toString().padStart(6, "0");
  await clearOtpTries(env.AUTH_CODES, key);
  await env.AUTH_CODES.put(readyKey("phone", person, state), pendingBadge, { expirationTtl: ttl * 2 });
  await env.AUTH_CODES.put(key, JSON.stringify({ phone, attempts: 0, ...(code && { code }) }), { expirationTtl: ttl });
  const sent = managed
    ? await sendPhoneVerification(smsEnv(env), phone)
    : await sendSms(smsEnv(env), phone, `${code} is your ${whitelabel.brand.name} code to verify this number for a badge. It expires in 10 minutes.`);
  if (!sent.ok) return response({ error: "Home could not text the code to that number." }, 502);
  return response({ state, person, delivery: "sent" });
}
async function confirmPhone(env: FnContext["env"], t: Target, raw: unknown) {
  const otp = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{4,8}$/.test(otp)) return response({ error: "Enter the code from the text message." }, 400);
  const key = phoneKey(t.person, t.state);
  const saved = await env.AUTH_CODES.get(key);
  if (!saved) return response({ error: "The code expired. Send a new one." }, 410);
  const rec = JSON.parse(saved) as { phone: string; code?: string; attempts: number };
  const admit = await admitOtpTry(env.AUTH_CODES, key);
  const attempts = (rec.attempts ?? 0) + 1;
  if ((admit && !admit.allowed) || attempts > MAX_ATTEMPTS) {
    await env.AUTH_CODES.delete(key);
    return response({ error: "Too many attempts. Send a new code." }, 429);
  }
  const right = rec.code ? rec.code === otp : (await checkPhoneVerification(smsEnv(env), rec.phone, otp)).approved;
  if (!right) {
    await countSignin(env.AUTH_CODES, env as unknown as Record<string, unknown>, "failPerAddressHour", await phoneHash(rec.phone));
    await env.AUTH_CODES.put(key, JSON.stringify({ ...rec, attempts }), { expirationTtl: ttl });
    return response({ error: "That code is not correct." }, 400);
  }
  await env.AUTH_CODES.delete(key);
  await clearOtpTries(env.AUTH_CODES, key);
  const evidence = await saveEvidence(env, "phone", t.person, t.state, {
    type: "PhoneCredential",
    statement: "I verified my phone number.",
    claims: { phone: rec.phone, verificationMethod: "SmsOneTimeCode" },
  });
  return evidence ? response({ ok: true }) : expired("phone");
}
type Sent =
  | { ok: true; result: { delivery: "sent" | "logged"; devCode?: string } }
  | { ok: false; response: Response };
async function sendCode(
  { env }: FnContext,
  t: Target,
  email: string,
  holderOrg?: string,
): Promise<Sent> {
  const addressHash = digest(email);
  // The same limits as Home's sign-in codes: per caller, per address and for the whole Home. Requests arrive through
  // the wallet's agent, so the caller is the signed-in person rather than an IP address.
  const over = await checkThenCount(
    env.AUTH_CODES,
    env as unknown as Record<string, unknown>,
    [
      ["sendPerIpHour", "person:" + t.person],
      ["sendPerAddressHour", addressHash],
      ["sendPerAddressDay", addressHash],
      ["sendTotalDay", "all"],
    ],
  );
  if (over)
    return { ok: false, response: response({ error: TOO_MANY, reason: "rate_limited" }, 429) };
  const code = (crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000)
    .toString()
    .padStart(6, "0");
  const key = codeKey(t.person, t.state);
  await clearOtpTries(env.AUTH_CODES, key);
  await env.AUTH_CODES.put(
    key,
    JSON.stringify({ email, code, attempts: 0, ...(holderOrg && { holderOrg }) }),
    { expirationTtl: ttl },
  );
  const purpose = holderOrg
    ? "your organization's MyOrgWallet email credential"
    : "your MyOrgWallet email credential";
  const brand = whitelabel.brand.name;
  // Counted above with Home's sign-in code limits, so the general mail caps do not count it again.
  const sent = await sendEmail(env, {
    signinCode: true,
    to: email,
    subject: `${code} is your ${brand} email verification code`,
    text: `Your code to verify this address for ${purpose} is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`,
    html: `<p style="font-size:15px">Your code to verify this address for ${purpose}:</p><p style="font-size:30px;font-weight:700;letter-spacing:4px;margin:8px 0">${code}</p><p style="font-size:13px;color:#6b7280">Expires in 10 minutes. If you did not request it, ignore this email.</p>`,
  });
  if (!sent.ok)
    return { ok: false, response: response({ error: "Home could not send the code." }, 502) };
  const echo = !emailSendingEnabled(env) && env.DEV_OTP_ECHO === "true";
  return {
    ok: true,
    result: {
      delivery: emailSendingEnabled(env) ? "sent" : "logged",
      ...(echo && { devCode: code }),
    },
  };
}

async function verifyCode(env: FnContext["env"], t: Target, raw: unknown) {
  const otp = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{6}$/.test(otp))
    return response({ error: "Enter the 6-digit code." }, 400);
  const key = codeKey(t.person, t.state);
  const saved = await env.AUTH_CODES.get(key);
  if (!saved)
    return response({ error: "The code expired. Send a new one." }, 410);
  const rec = JSON.parse(saved) as {
    email: string;
    code: string;
    attempts: number;
    holderOrg?: string;
  };
  const admit = await admitOtpTry(env.AUTH_CODES, key);
  if (admit && !admit.allowed) {
    await env.AUTH_CODES.delete(key);
    return response({ error: "Too many attempts. Send a new code." }, 429);
  }
  if (rec.code !== otp) {
    await countSignin(
      env.AUTH_CODES,
      env as unknown as Record<string, unknown>,
      "failPerAddressHour",
      digest(rec.email),
    );
    const attempts = (rec.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await env.AUTH_CODES.delete(key);
      return response({ error: "Too many attempts. Send a new code." }, 429);
    }
    await env.AUTH_CODES.put(key, JSON.stringify({ ...rec, attempts }), {
      expirationTtl: ttl,
    });
    return response({ error: "That code is not correct." }, 400);
  }
  await env.AUTH_CODES.delete(key);
  await clearOtpTries(env.AUTH_CODES, key);
  if (rec.holderOrg) {
    // The organization's contact address: signed for the organization, returned for the steward to issue.
    const evidence = await saveEvidence(
      env,
      "email",
      t.person,
      t.state,
      {
        type: "EmailCredential",
        statement: "The organization verified its contact email address.",
        claims: {
          email: rec.email,
          purpose: "organization contact",
          verificationMethod: "EmailOneTimeCode",
        },
      },
      rec.holderOrg,
    );
    if (!evidence) return expired("email");
    return response({ ok: true, holderOrg: rec.holderOrg, draft: evidence.draft });
  }
  const evidence = await saveEvidence(env, "email", t.person, t.state, {
    type: "EmailCredential",
    statement: "I verified my email address.",
    claims: { email: rec.email, verificationMethod: "EmailOneTimeCode" },
  });
  if (!evidence) return expired("email");
  return response({ ok: true });
}

/** Signs the draft for the MyOrgWallet workspace and fills the badge the wallet prepared, exactly once. */
async function saveEvidence(
  env: FnContext["env"],
  provider: BadgeProvider,
  person: string,
  state: string,
  base: { type: string; statement: string; claims: Record<string, string> },
  holderOrg?: string,
) {
  const draft = {
    type: base.type,
    statement: base.statement,
    validFrom: new Date().toISOString(),
    claims: { ...base.claims, connectedBy: person, requestId: state },
  };
  const proofInput = keccak256(
    toBytes(
      canonicalize({
        audience: "myorgwallet-app.workspace",
        holder: holderOrg ?? person,
        draft,
      }),
    ),
  );
  const { signer } = await getServer(env);
  const homeProof = await new CompactSign(toBytes(proofInput))
    .setProtectedHeader({
      alg: signer.alg,
      kid: signer.kid,
      typ: holderOrg ? orgEmailProof : proofType[provider],
    })
    .sign(signer.privateKey);
  const evidence = {
    draft: { ...draft, claims: { ...draft.claims, homeProof } },
    walletApproved: true,
  };
  const ok = await env.AUTH_CODES.compareAndSet?.(
    readyKey(provider, person, state),
    pendingBadge,
    JSON.stringify(evidence),
  );
  return ok ? evidence : undefined;
}
