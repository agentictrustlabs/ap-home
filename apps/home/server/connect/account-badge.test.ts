import { beforeAll, beforeEach, afterEach, it, expect, vi } from "vitest";
import { SignJWT, generateKeyPair, exportJWK, compactVerify } from "jose";
import { keccak256, toBytes, toHex } from "viem";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import type { Env } from "../_lib/server-broker";
import { accountBadge, readyKey } from "./account-badge";
import { onRequestGet as googleCallback } from "../oidc/google/callback";

const home = "https://www.faithnet.me";
const person = "0x" + "1".repeat(40);
const session = vi.hoisted(() => vi.fn());
vi.mock("../_lib/connector-session", () => ({ connectorSession: session }));
const appBearer = vi.hoisted(() => vi.fn());
vi.mock("../_lib/person-bearer", () => ({ personFromBearer: appBearer }));
const sent = vi.hoisted(() => vi.fn());
vi.mock("../_lib/email-sender", () => ({
  sendEmail: sent,
  emailSendingEnabled: () => true,
}));
const records = new Map<string, string>();
const env = {
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  GOOGLE_REDIRECT_URI: home + "/oidc/google/callback",
  BROKER_KID: "home-test",
  AUTH_CODES: {
    get: async (k: string) => records.get(k) ?? null,
    put: async (k: string, v: string) => {
      records.set(k, v);
    },
    delete: async (k: string) => {
      records.delete(k);
    },
    compareAndSet: async (
      key: string,
      expected: string,
      replacement: string,
    ) => {
      if (records.get(key) !== expected) return false;
      records.set(key, replacement);
      return true;
    },
    take: async (k: string) => {
      const result = records.get(k);
      records.delete(k);
      return result ?? null;
    },
  },
} as unknown as Env;
let google: Awaited<ReturnType<typeof generateKeyPair>>, broker: typeof google;
beforeAll(async () => {
  google = await generateKeyPair("RS256");
  broker = await generateKeyPair("ES256", { extractable: true });
  env.BROKER_PRIVATE_JWK = JSON.stringify(await exportJWK(broker.privateKey));
});
beforeEach(() => {
  records.clear();
  sent.mockReset();
  sent.mockResolvedValue({ ok: true });
  appBearer.mockReset();
  appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
  session.mockResolvedValue({ person, token: "home-session" });
});
afterEach(() => vi.unstubAllGlobals());

function call(body: object, origin: string | null = home) {
  return accountBadge({
    env,
    request: new Request(home + "/connect/account-badge", {
      method: "POST",
      headers: origin ? { origin } : {},
      body: JSON.stringify(body),
    }),
  });
}
async function prepare(provider: "google" | "email") {
  const r = await call({ provider, action: "prepare" }, null);
  expect(r.status).toBe(200);
  const { state, person: who } = await r.json();
  expect(who).toBe(person);
  expect(state).toMatch(/^badge-[0-9a-f-]{36}$/);
  return state as string;
}
async function expectSigned(
  draft: {
    type: string;
    statement: string;
    validFrom: string;
    claims: Record<string, string>;
  },
  typ: string,
  holder = person,
) {
  const { homeProof, ...claims } = draft.claims;
  const proof = await compactVerify(homeProof!, broker.publicKey, {
    algorithms: ["ES256"],
  });
  expect(proof.protectedHeader.typ).toBe(typ);
  expect(toHex(proof.payload)).toBe(
    keccak256(
      toBytes(
        canonicalize({
          audience: "myorgwallet-app.workspace",
          holder,
          draft: { ...draft, claims },
        }),
      ),
    ),
  );
}

it("only MyOrgWallet's app token can prepare a badge", async () => {
  appBearer.mockResolvedValue({ person, via: "app", client: "other-app" });
  expect(
    (await call({ provider: "google", action: "prepare" }, null)).status,
  ).toBe(403);
  expect(
    (await call({ provider: "github", action: "prepare" }, null)).status,
  ).toBe(400);
});

it("verifies a Google account at the shared Google callback and signs a personal Social Account badge", async () => {
  const state = await prepare("google");
  expect(
    (
      await call(
        { provider: "google", action: "start", state },
        "https://evil.test",
      )
    ).status,
  ).toBe(403);
  const start = await call({ provider: "google", action: "start", state });
  expect(start.status).toBe(200);
  const url = new URL((await start.json()).url);
  expect(url.origin + url.pathname).toBe(
    "https://accounts.google.com/o/oauth2/v2/auth",
  );
  expect(url.searchParams.get("redirect_uri")).toBe(env.GOOGLE_REDIRECT_URI);
  const oauthState = url.searchParams.get("state")!;
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  expect(cookie.startsWith("__Host-mow-google-badge-" + oauthState + "=")).toBe(
    true,
  );

  const idToken = await new SignJWT({
    nonce: url.searchParams.get("nonce")!,
    email: "member@example.test",
    email_verified: true,
    name: "Test Member",
  })
    .setSubject("google-subject")
    .setProtectedHeader({ alg: "RS256", kid: "google-test" })
    .setIssuer("https://accounts.google.com")
    .setAudience("google-client")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(google.privateKey);
  const jwk = {
    ...(await exportJWK(google.publicKey)),
    kid: "google-test",
    alg: "RS256",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const u = String(input);
      if (u === "https://oauth2.googleapis.com/token")
        return Response.json({
          id_token: idToken,
          access_token: "google-access",
        });
      if (u === "https://www.googleapis.com/oauth2/v3/certs")
        return Response.json({ keys: [jwk] });
      throw Error("Unexpected provider call " + u);
    }),
  );
  const back = (c: string) =>
    googleCallback({
      env,
      request: new Request(
        home +
          "/oidc/google/callback?" +
          new URLSearchParams({ state: oauthState, code: "google-code" }),
        { headers: { cookie: c } },
      ),
    });
  expect((await back("unrelated=1")).status).toBe(403);
  const done = await back(cookie);
  expect(done.status).toBe(303);
  const location = new URL(done.headers.get("location")!);
  expect(location.pathname).toBe("/wallet-record");
  const request = JSON.parse(
    new URLSearchParams(location.hash.slice(1)).get("request")!,
  );
  expect(request).toEqual({
    action: "google",
    state,
    person,
    outcome: "ready",
  });
  // The stash is single-use.
  expect((await back(cookie)).status).toBe(400);

  const review = await call({ provider: "google", action: "review", state });
  expect(review.status).toBe(200);
  const { draft, walletApproved } = await review.json();
  expect(walletApproved).toBe(true);
  expect(draft.type).toBe("SocialAccountCredential");
  expect(draft.claims).toMatchObject({
    platform: "Google",
    providerSubject: "google-subject",
    accountName: "Test Member",
    connectedBy: person,
    requestId: state,
    verificationMethod: "OpenIDConnect",
  });
  expect(draft.claims.email).toBeUndefined();
  await expectSigned(draft, "google-account+jws");
});

it("returns a cancelled Google consent to the wallet record without evidence", async () => {
  const state = await prepare("google");
  const start = await call({ provider: "google", action: "start", state });
  const oauthState = new URL((await start.json()).url).searchParams.get(
    "state",
  )!;
  const done = await googleCallback({
    env,
    request: new Request(
      home +
        "/oidc/google/callback?" +
        new URLSearchParams({ state: oauthState, error: "access_denied" }),
      { headers: { cookie: start.headers.get("set-cookie")!.split(";")[0]! } },
    ),
  });
  const request = JSON.parse(
    new URLSearchParams(
      new URL(done.headers.get("location")!).hash.slice(1),
    ).get("request")!,
  );
  expect(request.outcome).toBe("cancelled");
  expect(
    (await call({ provider: "google", action: "review", state })).status,
  ).toBe(410);
});

it("verifies an email address the wallet relays with a one-time code and signs a personal Email credential", async () => {
  expect(
    (await call({ provider: "email", action: "prepare", email: "not-an-email" }, null)).status,
  ).toBe(400);
  const prepared = await call(
    { provider: "email", action: "prepare", email: " Member@Example.TEST " },
    null,
  );
  expect(prepared.status).toBe(200);
  const { state, person: who, delivery } = await prepared.json();
  expect(who).toBe(person);
  expect(delivery).toBe("sent");
  expect(sent).toHaveBeenCalledTimes(1);
  const mail = sent.mock.calls[0]![1];
  expect(mail.to).toBe("member@example.test");
  const code = mail.text.match(/\b(\d{6})\b/)![1];
  const wrong = code === "000000" ? "111111" : "000000";
  const confirm = (c: string) =>
    call({ provider: "email", action: "confirm", state, code: c }, null);
  expect((await confirm(wrong)).status).toBe(400);
  expect(
    (await call({ provider: "email", action: "review", state })).status,
  ).toBe(410);
  // Another app's token cannot use this badge's code.
  appBearer.mockResolvedValueOnce({ person, via: "app", client: "other-app" });
  expect((await confirm(code)).status).toBe(403);
  // Nor can another person's MyOrgWallet token.
  appBearer.mockResolvedValueOnce({
    person: "0x" + "3".repeat(40),
    via: "app",
    client: "myorgwallet",
  });
  expect((await confirm(code)).status).toBe(410);
  expect((await confirm(code)).status).toBe(200);
  expect((await confirm(code)).status).toBe(410);
  const { draft, walletApproved } = await (
    await call({ provider: "email", action: "review", state })
  ).json();
  expect(walletApproved).toBe(true);
  expect(draft.type).toBe("EmailCredential");
  expect(draft.claims).toMatchObject({
    email: "member@example.test",
    connectedBy: person,
    requestId: state,
    verificationMethod: "EmailOneTimeCode",
  });
  await expectSigned(draft, "email-address+jws");
});

it("stops accepting codes after five wrong attempts", async () => {
  const { state } = await (
    await call({ provider: "email", action: "prepare", email: "member@example.test" }, null)
  ).json();
  const code = sent.mock.calls[0]![1].text.match(/\b(\d{6})\b/)![1];
  const wrong = code === "000000" ? "111111" : "000000";
  const confirm = (c: string) =>
    call({ provider: "email", action: "confirm", state, code: c }, null);
  for (let i = 0; i < 4; i++) expect((await confirm(wrong)).status).toBe(400);
  expect((await confirm(wrong)).status).toBe(429);
  expect((await confirm(code)).status).toBe(410);
});

it("refuses a badge the wallet did not prepare", async () => {
  const state = "badge-" + crypto.randomUUID();
  expect(
    (await call({ provider: "email", action: "confirm", state, code: "123456" }, null))
      .status,
  ).toBe(410);
  expect(
    (await call({ provider: "google", action: "start", state })).status,
  ).toBe(410);
  expect(records.has(readyKey("email", person, state))).toBe(false);
  expect(sent).not.toHaveBeenCalled();
});

it("signs an organization's contact address for that organization and returns the draft", async () => {
  const org = "0x" + "4".repeat(40);
  const r = await call(
    { provider: "email", action: "prepare", email: "Info@Example.test", holderOrg: org.toUpperCase().replace("0X", "0x") },
    null,
  );
  expect(r.status).toBe(200);
  const { state } = await r.json();
  const mail = sent.mock.calls[0]![1];
  expect(mail.to).toBe("info@example.test");
  expect(mail.text).toContain("your organization's MyOrgWallet email credential");
  const code = mail.text.match(/\b(\d{6})\b/)![1];
  const ok = await call({ provider: "email", action: "confirm", state, code }, null);
  expect(ok.status).toBe(200);
  const { holderOrg, draft } = await ok.json();
  expect(holderOrg).toBe(org);
  expect(draft.claims).toMatchObject({
    email: "info@example.test",
    purpose: "organization contact",
    connectedBy: person,
    requestId: state,
    verificationMethod: "EmailOneTimeCode",
  });
  await expectSigned(draft, "org-email-address+jws", org);
  // Only email badges name an organization, and never the person's own account.
  expect((await call({ provider: "google", action: "prepare", holderOrg: org }, null)).status).toBe(400);
  expect(
    (await call({ provider: "email", action: "prepare", email: "a@b.test", holderOrg: person }, null)).status,
  ).toBe(400);
  expect(
    (await call({ provider: "email", action: "prepare", email: "a@b.test", holderOrg: "org" }, null)).status,
  ).toBe(400);
});
