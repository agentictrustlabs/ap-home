// A phone badge by a texted code: Home signs the number only after the code matches.
import { beforeAll, beforeEach, it, expect, vi } from "vitest";
import { generateKeyPair, exportJWK, compactVerify } from "jose";
import type { Env } from "../_lib/server-broker";
import { accountBadge } from "./account-badge";

const home = "https://www.faithnet.me";
const person = "0x" + "1".repeat(40);
const appBearer = vi.hoisted(() => vi.fn());
vi.mock("../_lib/person-bearer", () => ({ personFromBearer: appBearer }));
const texted = vi.hoisted(() => vi.fn());
vi.mock("../_lib/sms-sender", async (real) => ({
  ...(await real<typeof import("../_lib/sms-sender")>()),
  smsVerifyEnabled: () => false,
  smsMessagingEnabled: () => true,
  sendSms: texted,
}));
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
  texted.mockReset();
  texted.mockResolvedValue({ ok: true });
  appBearer.mockReset();
  appBearer.mockResolvedValue({ person, via: "app", client: "myorgwallet" });
});
const call = (body: object) =>
  accountBadge({ env, request: new Request(home + "/connect/account-badge", { method: "POST", body: JSON.stringify({ provider: "phone", ...body }) }) });

it("texts a code and signs the number once the code matches", async () => {
  expect((await call({ action: "prepare", phone: "nonsense" })).status).toBe(400);
  const { state } = (await (await call({ action: "prepare", phone: "303 555 0123" })).json()) as { state: string };
  expect(texted).toHaveBeenCalledOnce();
  const [, to, words] = texted.mock.calls[0]!;
  expect(to).toBe("+13035550123");
  const code = String(words).match(/\d{6}/)![0];
  expect((await call({ action: "confirm", state, code: code === "000000" ? "000001" : "000000" })).status).toBe(400);
  expect([...records.keys()].some((k) => k.startsWith("phone-badge:review:") && records.get(k)!.startsWith("{"))).toBe(false);
  expect(await (await call({ action: "confirm", state, code })).json()).toEqual({ ok: true });
  const saved = JSON.parse([...records].find(([k]) => k.startsWith("phone-badge:review:"))![1]) as { draft: { type: string; claims: Record<string, string> } };
  expect(saved.draft).toMatchObject({ type: "PhoneCredential", claims: { phone: "+13035550123", verificationMethod: "SmsOneTimeCode", connectedBy: person, requestId: state } });
  expect((await compactVerify(saved.draft.claims.homeProof!, broker.publicKey)).protectedHeader.typ).toBe("phone-number+jws");
  // The code is spent.
  expect((await call({ action: "confirm", state, code })).status).toBe(410);
});

it("takes the request only from an app registered to ask", async () => {
  appBearer.mockResolvedValue({ person, via: "app", client: "another-app" });
  expect((await call({ action: "prepare", phone: "+13035550123" })).status).toBe(403);
  expect(texted).not.toHaveBeenCalled();
});
