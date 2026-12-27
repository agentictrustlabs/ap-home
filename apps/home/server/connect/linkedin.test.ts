import { beforeAll, beforeEach, afterEach, it, expect, vi } from "vitest";
import { SignJWT, generateKeyPair, exportJWK, compactVerify } from "jose";
import { getAddress, keccak256, toBytes, toHex } from "viem";
import { toCanonicalAgentId } from "@agenticprimitives/identity-directory-adapters";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import type { Env } from "../_lib/server-broker";
import { startOrReview, finishLinkedIn } from "./linkedin";
import { POST as startAtHome } from "../../app/oidc/linkedin/start/route";
vi.mock("../../app/_lib/env", () => ({ makeEnv: () => env }));

const home = "https://www.faithnet.me",
  issuer = "https://www.linkedin.com/oauth";
const person = "0x" + "1".repeat(40),
  org = "0x" + "2".repeat(40),
  state = crypto.randomUUID();
const session = vi.hoisted(() => vi.fn());
vi.mock("../_lib/connector-session", () => ({ connectorSession: session }));
const appBearer = vi.hoisted(() => vi.fn());
vi.mock("../_lib/person-bearer", () => ({ personFromBearer: appBearer }));
const records = new Map<string, string>();
const env = {
  LINKEDIN_CLIENT_ID: "client",
  LINKEDIN_CLIENT_SECRET: "test-secret",
  BROKER_KID: "home-test",
  AUTH_CODES: {
    get: async (k: string) => records.get(k) ?? null,
    put: async (k: string, v: string) => {
      records.set(k, v);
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
let provider: Awaited<ReturnType<typeof generateKeyPair>>,
  broker: typeof provider;
beforeAll(async () => {
  provider = await generateKeyPair("RS256");
  broker = await generateKeyPair("ES256", { extractable: true });
  env.BROKER_PRIVATE_JWK = JSON.stringify(await exportJWK(broker.privateKey));
});
beforeEach(() => {
  records.clear();
  appBearer.mockReset();
  session.mockResolvedValue({ person, token: "home-session" });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
function post(
  action: string,
  holderOrg?: string,
  requestState = String(state),
) {
  if (action === "start")
    return startAtHome(
      new Request(home + "/oidc/linkedin/start", {
        method: "POST",
        headers: { origin: home },
        body: JSON.stringify({ state: requestState, holderOrg }),
      }),
    );
  return startOrReview({
    env,
    request: new Request(home + "/connect/linkedin", {
      method: "POST",
      headers: { origin: home },
      body: JSON.stringify({ action, state: requestState, holderOrg }),
    }),
  });
}
function callback(
  state: string,
  cookie: string,
  params: Record<string, string>,
) {
  return finishLinkedIn({
    env,
    request: new Request(
      home +
        "/oidc/linkedin/callback?" +
        new URLSearchParams({ state, ...params }),
      { headers: { cookie } },
    ),
  });
}
async function start(holderOrg?: string) {
  const result = await post("start", holderOrg);
  expect(result.status).toBe(200);
  const q = new URL((await result.json()).url).searchParams;
  expect(q.get("scope")).toBe("openid profile");
  expect(q.has("code_challenge")).toBe(false);
  expect(q.has("code_challenge_method")).toBe(false);
  expect(q.has("code_verifier")).toBe(false);
  expect(q.has("client_secret")).toBe(false);
  return {
    flow: q.get("state")!,
    nonce: q.get("nonce")!,
    cookie: result.headers.get("set-cookie")!.split(";")[0]!,
  };
}
function outcome(r: Response) {
  const u = new URL(r.headers.get("location")!);
  expect(u.origin + u.pathname).toBe(home + "/wallet-record");
  return JSON.parse(new URLSearchParams(u.hash.slice(1)).get("request")!)
    .outcome;
}
async function providerResponse(
  nonce: string | undefined,
  returnedSubject = "member-pairwise-id",
  issuedAt = Math.floor(Date.now() / 1000),
) {
  // LinkedIn's ID token carries no nonce; tests pass one only to check a carried nonce is still verified.
  const token = await new SignJWT(nonce === undefined ? {} : { nonce })
    .setSubject("member-pairwise-id")
    .setProtectedHeader({ alg: "RS256", kid: "linkedin-test" })
    .setIssuer(issuer)
    .setAudience("client")
    .setIssuedAt(issuedAt)
    .setExpirationTime("5m")
    .sign(provider.privateKey);
  const jwk = {
    ...(await exportJWK(provider.publicKey)),
    kid: "linkedin-test",
    alg: "RS256",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.endsWith("/accessToken")) {
        expect(
          new URLSearchParams(init!.body as URLSearchParams).get(
            "redirect_uri",
          ),
        ).toBe(env.LINKEDIN_REDIRECT_URI || home + "/oidc/linkedin/callback");
        return Response.json({
          id_token: token,
          access_token: "provider-access-token",
        });
      }
      if (u.endsWith("/jwks")) return Response.json({ keys: [jwk] });
      if (u === "https://api.linkedin.com/v2/userinfo")
        return Response.json({
          sub: returnedSubject,
          name: "Test Member",
          email: "omitted@example.test",
        });
      throw Error("Unexpected provider call");
    }),
  );
}
it("resumes the provider exchange and signs personal Social Account facts", async () => {
  const { flow, cookie } = await start();
  await providerResponse(undefined);
  expect(
    (await callback(flow, "wrong=cookie", { code: "provider-code" })).status,
  ).toBe(400);
  expect(outcome(await callback(flow, cookie, { code: "provider-code" }))).toBe(
    "ready",
  );
  const exchange = vi
    .mocked(fetch)
    .mock.calls.find(([url]) => String(url).endsWith("/accessToken"));
  const form = new URLSearchParams(String(exchange?.[1]?.body));
  expect(form.get("client_secret")).toBe(env.LINKEDIN_CLIENT_SECRET);
  expect(form.has("code_verifier")).toBe(false);
  expect((await callback(flow, cookie, { code: "provider-code" })).status).toBe(
    400,
  );
  const { draft, walletApproved } = await (await post("review")).json();
  expect(walletApproved).toBe(false);
  expect(draft.type).toBe("SocialAccountCredential");
  const { homeProof, ...claims } = draft.claims;
  expect(claims).toMatchObject({
    platform: "LinkedIn",
    providerSubject: "member-pairwise-id",
    requestId: state,
    accountName: "Test Member",
    connectedBy: person,
  });
  const proof = await compactVerify(homeProof, broker.publicKey, {
    algorithms: ["ES256"],
  });
  expect(proof.protectedHeader.typ).toBe("linkedin-account+jws");
  expect(toHex(proof.payload)).toBe(
    keccak256(
      toBytes(
        canonicalize({
          audience: "myorgwallet-app.workspace",
          holder: person,
          draft: { ...draft, claims },
        }),
      ),
    ),
  );
  expect(JSON.stringify([...records.values()])).not.toMatch(
    /omitted@example|provider-access-token|provider-code/,
  );
  session.mockResolvedValue({
    person: "0x" + "3".repeat(40),
    token: "other-session",
  });
  expect((await post("review")).status).toBe(410);
});
it("identifies missing provider configuration so a member can return to the wallet", async () => {
  const secret = env.LINKEDIN_CLIENT_SECRET;
  try {
    delete env.LINKEDIN_CLIENT_SECRET;
    const result = await post("start");
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({
      code: "linkedin_unconfigured",
    });
  } finally {
    env.LINKEDIN_CLIENT_SECRET = secret;
  }
});

it("refuses to create or retrieve an organization LinkedIn badge", async () => {
  expect((await post("start", org)).status).toBe(400);
  expect((await post("review", org)).status).toBe(400);
  const { flow, cookie } = await start();
  const key = "linkedin:flow:" + flow;
  records.set(
    key,
    JSON.stringify({ ...JSON.parse(records.get(key)!), holderOrg: org }),
  );
  expect(
    outcome(await callback(flow, cookie, { code: "stale-org-request" })),
  ).toBe("failed");
  expect((await post("review")).status).toBe(410);
});
it("handles denial, a mismatched nonce, and a different userinfo subject without issuing evidence", async () => {
  for (const cause of ["declined", "nonce", "subject"]) {
    const { flow, nonce, cookie } = await start();
    await providerResponse(
      cause === "nonce" ? "wrong" : nonce,
      cause === "subject" ? "another-member" : undefined,
    );
    expect(
      outcome(
        await callback(
          flow,
          cookie,
          cause === "declined" ? { error: "access_denied" } : { code: "code" },
        ),
      ),
    ).toBe(cause === "declined" ? "cancelled" : "failed");
    expect((await post("review")).status).toBe(410);
  }
});

it("uses the registered wallet callback for both authorization and token exchange", async () => {
  env.LINKEDIN_REDIRECT_URI = "http://localhost:4173/linkedincallback";
  try {
    const started = await post("start");
    const url = new URL((await started.json()).url);
    expect(url.searchParams.get("redirect_uri")).toBe(
      env.LINKEDIN_REDIRECT_URI,
    );
    await providerResponse(url.searchParams.get("nonce")!);
    const cookie = started.headers.get("set-cookie")!.split(";")[0]!;
    expect(
      outcome(
        await callback(url.searchParams.get("state")!, cookie, {
          code: "provider-code",
        }),
      ),
    ).toBe("ready");
  } finally {
    delete env.LINKEDIN_REDIRECT_URI;
  }
});

it("reserves automatic issuance only for the signed-in wallet client and matching personal Home", async () => {
  for (const who of [
    null,
    { person, via: "session" },
    { person, via: "app", client: "other" },
  ]) {
    appBearer.mockResolvedValue(who);
    expect((await post("prepare")).status).toBe(403);
  }
  appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
  const prep = await (await post("prepare")).json();
  expect(prep.person).toBe(person);
  expect(prep.state).not.toBe(state);
  expect(appBearer.mock.lastCall?.[2]).toEqual({
    apps: "listed",
    route: "linkedin-badge",
  });
  session.mockResolvedValue({ person: org });
  expect((await post("start", undefined, prep.state)).status).toBe(410);
  session.mockResolvedValue({ person });
  const startBadge = async () => {
    const result = await post("start", undefined, prep.state);
    expect(result.status).toBe(200);
    const q = new URL((await result.json()).url).searchParams;
    return {
      flow: q.get("state")!,
      nonce: q.get("nonce")!,
      cookie: result.headers.get("set-cookie")!.split(";")[0]!,
    };
  };
  const denied = await startBadge();
  expect(
    outcome(
      await callback(denied.flow, denied.cookie, { error: "access_denied" }),
    ),
  ).toBe("cancelled");
  expect((await post("review", undefined, prep.state)).status).toBe(410);
  const approved = await startBadge(),
    duplicate = await startBadge();
  await providerResponse(approved.nonce);
  expect(
    outcome(await callback(approved.flow, approved.cookie, { code: "ok" })),
  ).toBe("ready");
  const result = await (await post("review", undefined, prep.state)).json();
  expect(result).toMatchObject({
    walletApproved: true,
    draft: {
      type: "SocialAccountCredential",
      claims: { connectedBy: person, requestId: prep.state },
    },
  });
  await providerResponse(duplicate.nonce);
  expect(
    outcome(
      await callback(duplicate.flow, duplicate.cookie, { code: "duplicate" }),
    ),
  ).toBe("failed");
  expect(await (await post("review", undefined, prep.state)).json()).toEqual(
    result,
  );
  expect((await post("start", undefined, prep.state)).status).toBe(410);
});

it("recognizes an older request and restarts its verification without consuming badge approval", async () => {
  appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
  const badge = await (await post("prepare")).json();
  const started = await post("start", undefined, badge.state);
  const flow = new URL((await started.json()).url).searchParams.get("state")!;
  const cookie = started.headers.get("set-cookie")!.split(";")[0]!;
  const key = "linkedin:flow:" + flow;
  const old = JSON.parse(records.get(key)!);
  delete old.oauthState;
  delete old.codeVerifier;
  records.set(key, JSON.stringify(old));
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const returned = await callback(flow, cookie, {
    code: "older-provider-code",
  });
  const request = JSON.parse(
    new URLSearchParams(
      new URL(returned.headers.get("location")!).hash.slice(1),
    ).get("request")!,
  );
  expect(request).toEqual({ action: "linkedin", state: badge.state, person });
  expect(network).not.toHaveBeenCalled();
  expect((await post("review", undefined, badge.state)).status).toBe(410);
  expect((await post("start", undefined, badge.state)).status).toBe(200);
});

it("keeps Home's ten-minute evidence limit when using the shared OIDC verifier", async () => {
  const { flow, nonce, cookie } = await start();
  await providerResponse(nonce, undefined, Math.floor(Date.now() / 1000) - 601);
  expect(
    outcome(await callback(flow, cookie, { code: "valid-but-stale" })),
  ).toBe("failed");
  expect((await post("review")).status).toBe(410);
});

it("keeps older Home tabs on the same LinkedIn provider flow", async () => {
  const r = await startOrReview({
    env,
    request: new Request(home + "/connect/linkedin", {
      method: "POST",
      headers: { origin: home },
      body: JSON.stringify({ action: "start", state }),
    }),
  });
  expect(r.status).toBe(200);
  expect(new URL((await r.json()).url).searchParams.has("code_challenge")).toBe(
    false,
  );
});

it("accepts a LinkedIn token stamped up to a minute ahead of Home's clock", async () => {
  const { flow, cookie } = await start();
  await providerResponse(
    undefined,
    undefined,
    Math.floor(Date.now() / 1000) + 30,
  );
  expect(outcome(await callback(flow, cookie, { code: "clock-skew" }))).toBe(
    "ready",
  );
});

it("reuses the LinkedIn verification from Connect for the same personal Home session", async () => {
  const delegate = getAddress("0x" + "4".repeat(40));
  const redirect = "http://localhost:4173/";
  const registered = vi
    .spyOn(await import("../../src/lib/oidc-clients"), "getClient")
    .mockReturnValue({
      client_id: "myorgwallet",
      name: "MyOrgWallet",
      delegate,
      redirect_uris: [redirect],
      allowed_scopes: ["openid", "profile", "agent"],
      allowed_delegation_templates: ["site-login"],
    });
  try {
    const query = new URLSearchParams({
      client_id: "myorgwallet",
      delegation_template: "site-login",
      redirect_uri: redirect,
      code_challenge: "p".repeat(43),
      state,
      nonce: crypto.randomUUID(),
      delegate,
    });
    const startFrom = (body: object) =>
      startAtHome(
        new Request(home + "/oidc/linkedin/start", {
          method: "POST",
          headers: { origin: home },
          body: JSON.stringify(body),
        }),
      );
    const connect = { state, connect: query.toString() };
    expect(
      (await startFrom({ ...connect, state: crypto.randomUUID() })).status,
    ).toBe(400);
    const altered = new URLSearchParams(query);
    altered.set("redirect_uri", "https://different.example/");
    expect(
      (await startFrom({ state, connect: altered.toString() })).status,
    ).toBe(400);
    expect(
      await (await startFrom({ ...connect, action: "status" })).json(),
    ).toEqual({ connected: false });
    const started = await startFrom(connect);
    const login = new URL((await started.json()).url);
    await providerResponse(login.searchParams.get("nonce")!);
    const returned = await callback(
      login.searchParams.get("state")!,
      started.headers.get("set-cookie")!.split(";")[0]!,
      { code: "ok" },
    );
    const resume = new URL(returned.headers.get("location")!);
    expect(resume.origin + resume.pathname).toBe(home + "/");
    for (const [key, value] of query)
      expect(resume.searchParams.get(key)).toBe(value);
    expect(resume.searchParams.get("linkedin_outcome")).toBe("ready");
    expect(resume.href).not.toContain("member-pairwise-id");
    expect(resume.href).not.toContain("provider-access-token");
    const calls = vi.mocked(fetch).mock.calls.length;
    expect(
      await (await startFrom({ ...connect, action: "status" })).json(),
    ).toEqual({ connected: true });
    appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
    const badge = await (await post("prepare")).json();
    const reused = await (
      await startFrom({ state: badge.state, reuseVerified: true })
    ).json();
    expect(reused).toMatchObject({
      walletApproved: true,
      draft: {
        claims: {
          platform: "LinkedIn",
          providerSubject: "member-pairwise-id",
          connectedBy: person,
          requestId: badge.state,
        },
      },
    });
    expect(await (await post("review", undefined, badge.state)).json()).toEqual(
      reused,
    );
    expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
    session.mockResolvedValue({ person, token: "different-session" });
    expect(
      await (await startFrom({ ...connect, action: "status" })).json(),
    ).toEqual({ connected: false });
    session.mockResolvedValue({ person: org, token: "home-session" });
    expect(
      await (await startFrom({ ...connect, action: "status" })).json(),
    ).toEqual({ connected: false });
    session.mockResolvedValue({ person, token: "home-session" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 601000);
    expect(
      await (await startFrom({ ...connect, action: "status" })).json(),
    ).toEqual({ connected: false });
  } finally {
    registered.mockRestore();
    vi.useRealTimers();
  }
});

it("lets an already email-authenticated person verify LinkedIn later without changing wallet identity", async () => {
  const { mintAgentSession } = await import("@agenticprimitives/connect");
  const { getServer } = await import("../_lib/server-broker");
  const { connectorSession } = await vi.importActual<
    typeof import("../_lib/connector-session")
  >("../_lib/connector-session");
  const originalAllow = env.ALLOWED_ISSUER_HOSTS;
  env.ALLOWED_ISSUER_HOSTS = "www.faithnet.me";
  session.mockImplementation(connectorSession);
  try {
    const { signer } = await getServer(env);
    const token = await mintAgentSession(
      {
        sub: toCanonicalAgentId(34348, getAddress(person)),
        aud: "demo-sso",
        iss: home,
        ttlSeconds: 600,
        principal: {
          kind: "oidc",
          id: "email#verified-email-hash",
          assurance: "onchain-confirmed",
          role: "custody-grade",
        },
        assurance: "onchain-confirmed",
      },
      signer,
    );
    appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
    const badge = await (await post("prepare")).json();
    const headers = {
      origin: home,
      host: "www.faithnet.me",
      authorization: "Bearer " + token,
    };
    const started = await startAtHome(
      new Request(home + "/oidc/linkedin/start", {
        method: "POST",
        headers,
        body: JSON.stringify({ state: badge.state, reuseVerified: true }),
      }),
    );
    expect(started.status).toBe(200);
    const login = new URL((await started.json()).url);
    await providerResponse(login.searchParams.get("nonce")!);
    expect(
      outcome(
        await callback(
          login.searchParams.get("state")!,
          started.headers.get("set-cookie")!.split(";")[0]!,
          { code: "ok" },
        ),
      ),
    ).toBe("ready");
    const review = await startOrReview({
      env,
      request: new Request(home + "/connect/linkedin", {
        method: "POST",
        headers,
        body: JSON.stringify({ state: badge.state, action: "review" }),
      }),
    });
    expect(await review.json()).toMatchObject({
      walletApproved: true,
      draft: {
        type: "SocialAccountCredential",
        claims: {
          connectedBy: person,
          providerSubject: "member-pairwise-id",
          requestId: badge.state,
        },
      },
    });
    expect(
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => String(url).endsWith("/accessToken")),
    ).toHaveLength(1);
  } finally {
    env.ALLOWED_ISSUER_HOSTS = originalAllow;
  }
});
