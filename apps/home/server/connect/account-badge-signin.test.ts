// The badge for how a person signed in: Home signs what the session already proves, and nothing else.
import { beforeAll, beforeEach, it, expect, vi } from "vitest";
import { generateKeyPair, exportJWK, compactVerify } from "jose";
import { createHash } from "node:crypto";
import type { Env } from "../_lib/server-broker";
import { accountBadge } from "./account-badge";

const home = "https://www.faithnet.me";
const person = "0x" + "1".repeat(40);
const appBearer = vi.hoisted(() => vi.fn());
vi.mock("../_lib/person-bearer", () => ({ personFromBearer: appBearer }));
const verified = vi.hoisted(() => vi.fn());
vi.mock("../_lib/home-session", () => ({ verifySession: verified }));
const records = new Map<string, string>();
const env = {
  BROKER_KID: "home-test",
  AUTH_CODES: {
    get: async (k: string) => records.get(k) ?? null,
    put: async (k: string, v: string) => { records.set(k, v); },
    delete: async (k: string) => { records.delete(k); },
    compareAndSet: async (k: string, expected: string, next: string) => records.get(k) === expected && (records.set(k, next), true),
  },
} as unknown as Env;
let broker: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  broker = await generateKeyPair("ES256", { extractable: true });
  env.BROKER_PRIVATE_JWK = JSON.stringify(await exportJWK(broker.privateKey));
});
beforeEach(() => {
  records.clear();
  appBearer.mockReset();
  // An app registered to ask at /wallet-record; this build's registry lists MyOrgWallet.
  appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
  verified.mockReset();
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const signedInWith = (principal: { kind: string; id: string }) =>
  verified.mockResolvedValue({ ok: true, session: { sub: "eip155:34348:" + person, principal } });
const call = (body: object, origin: string | null = home) =>
  accountBadge({ env, request: new Request(home + "/connect/account-badge", { method: "POST", headers: { authorization: "Bearer home-session", ...(origin ? { origin } : {}) }, body: JSON.stringify({ provider: "signin", ...body }) }) });
const prepared = async () => ((await (await call({ action: "prepare" }, null)).json()) as { state: string }).state;

it("prepares for a registered app and refuses one that is not", async () => {
  expect(await prepared()).toMatch(/^badge-/);
  appBearer.mockResolvedValue({ person, via: "app", client: "another-app" });
  expect((await call({ action: "prepare" }, null)).status).toBe(403);
});

it("signs the address an email session was opened with, and no other", async () => {
  const state = await prepared();
  signedInWith({ kind: "email", id: sha("ada@example.org") });
  expect(await (await call({ action: "resolve", state })).json()).toMatchObject({ need: "email" });
  expect((await call({ action: "resolve", state, email: "eve@example.org" })).status).toBe(409);
  expect(await (await call({ action: "resolve", state, email: "Ada@Example.org" })).json()).toEqual({ badge: "email" });
  const saved = JSON.parse([...records].find(([k]) => k.startsWith("email-badge:review:"))![1]) as { draft: { type: string; claims: Record<string, string> } };
  expect(saved.draft).toMatchObject({ type: "EmailCredential", claims: { email: "ada@example.org", verificationMethod: "EmailOneTimeCode", connectedBy: person, requestId: state } });
  expect((await compactVerify(saved.draft.claims.homeProof!, broker.publicKey)).protectedHeader.typ).toBe("email-address+jws");
  // Asking again answers the same, without signing twice.
  expect(await (await call({ action: "resolve", state, email: "ada@example.org" })).json()).toEqual({ badge: "email" });
});

it("treats a custody email session the same way", async () => {
  const state = await prepared();
  signedInWith({ kind: "oidc", id: "email#" + sha("ada@example.org") });
  expect(await (await call({ action: "resolve", state, email: "ada@example.org" })).json()).toEqual({ badge: "email" });
});

it("signs the Google account a Google session was opened with", async () => {
  const state = await prepared();
  signedInWith({ kind: "oidc", id: "https://accounts.google.com#1234567890" });
  expect(await (await call({ action: "resolve", state })).json()).toEqual({ badge: "google" });
  const saved = JSON.parse([...records].find(([k]) => k.startsWith("google-badge:review:"))![1]) as { draft: { type: string; claims: Record<string, string> } };
  expect(saved.draft).toMatchObject({ type: "SocialAccountCredential", claims: { platform: "Google", providerSubject: "1234567890", verificationMethod: "OpenIDConnect" } });
  expect((await compactVerify(saved.draft.claims.homeProof!, broker.publicKey)).protectedHeader.typ).toBe("google-account+jws");
});

it("signs the number a phone session was opened with", async () => {
  const state = await prepared();
  signedInWith({ kind: "oidc", id: "phone#" + sha("+13035550123") });
  expect(await (await call({ action: "resolve", state })).json()).toMatchObject({ need: "phone" });
  expect((await call({ action: "resolve", state, phone: "+13035550999" })).status).toBe(409);
  expect(await (await call({ action: "resolve", state, phone: "+1 (303) 555-0123" })).json()).toEqual({ badge: "phone" });
  const saved = JSON.parse([...records].find(([k]) => k.startsWith("phone-badge:review:"))![1]) as { draft: { type: string; claims: Record<string, string> } };
  expect(saved.draft).toMatchObject({ type: "PhoneCredential", claims: { phone: "+13035550123", verificationMethod: "SmsOneTimeCode" } });
  expect((await compactVerify(saved.draft.claims.homeProof!, broker.publicKey)).protectedHeader.typ).toBe("phone-number+jws");
});

it("vouches for nothing a session does not prove", async () => {
  const state = await prepared();
  signedInWith({ kind: "passkey", id: "abc" });
  expect((await call({ action: "resolve", state })).status).toBe(409);
  signedInWith({ kind: "email", id: sha("ada@example.org") });
  expect((await call({ action: "resolve", state: "badge-" + "0".repeat(36), email: "ada@example.org" })).status).toBe(410);
  expect((await call({ action: "resolve", state, email: "ada@example.org" }, "https://elsewhere.example")).status).toBe(403);
  verified.mockResolvedValue({ ok: false });
  expect((await call({ action: "resolve", state })).status).toBe(401);
});
