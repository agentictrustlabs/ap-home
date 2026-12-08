import { beforeEach, expect, it, vi } from "vitest";
import type { Address, Hex } from "viem";
import { workspaceHash } from "@ap-home/shared/myorgwallet-issuer";
import {
  issueWalletCredential,
  listHolderCredentialReferences,
  parseWalletIntent,
  organizationDeliveryEnabled,
  readHolderPackage,
  WALLET_ISSUER,
} from "./myorgwallet-record";

const port = vi.hoisted(() => ({
  request: vi.fn(),
  verify: vi.fn(),
  signer: vi.fn(),
}));
vi.mock("./myorgwallet-workspace", () => ({
  requestWorkspaceCredential: port.request,
}));
vi.mock("../home/onboarding", () => ({ signHashFor: port.signer }));
vi.mock("@ap-home/shared/myorgwallet-issuer", async (load) => ({
  ...(await load<typeof import("@ap-home/shared/myorgwallet-issuer")>()),
  verifyWorkspaceCredential: port.verify,
}));
const person = ("0x" + "1".repeat(40)) as Address;
const org = ("0x" + "2".repeat(40)) as Address;
const draft = {
  type: "EvidenceCredential",
  statement: "Organization evidence",
  claims: {},
  validFrom: "2026-12-08T12:00:00Z",
};
const intent = parseWalletIntent(
  JSON.stringify({
    action: "issue",
    person,
    holderOrg: org,
    state: crypto.randomUUID(),
    ...draft,
  }),
);
const bundle = {
  sdJwt: "example~disclosure~",
  delivery: "example delivery",
  binding: { keyId: "example" },
  salt: "example",
};
const hash = workspaceHash(bundle.sdJwt);
let owner = org;
let writes = 0;
let artifacts: { accessPolicy: string; folder: string; bytesB64: string }[] =
  [];
beforeEach(() => {
  owner = org;
  writes = 0;
  artifacts = [];
  vi.clearAllMocks();
  port.request.mockResolvedValue(bundle);
  port.verify.mockImplementation((stored, subject, digest) => {
    expect(stored).toEqual(bundle);
    expect(subject).toBe(org);
    expect(digest).toBe(hash);
    return draft;
  });
  port.signer.mockResolvedValue(vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer session",
      );
      if (init.method === "POST") {
        expect(url).toBe("/connect/library");
        const body = JSON.parse(String(init.body));
        expect(body.org).toBe(org);
        expect(body.action).toBe("save-batch");
        artifacts = body.artifacts;
        writes++;
        return Response.json({ ok: true, count: artifacts.length });
      }
      const q = new URL(url, "https://home.test").searchParams;
      expect(q.get("org")).toBe(org);
      expect(q.get("folder")).toBe("MyOrgWallet");
      return Response.json({ owner, ownerKind: "org", artifacts });
    }),
  );
});
it("issues for the organization, verifies its vault copy, and reuses it on a retry", async () => {
  expect(await issueWalletCredential("session", "wallet", intent)).toEqual({
    hash,
  });
  expect(port.signer).toHaveBeenCalledWith("wallet", org, { token: "session" });
  expect(port.request).toHaveBeenCalledWith(org, draft, expect.any(Function));
  expect(artifacts.map((a) => a.accessPolicy)).toEqual(["private", "private"]);
  const { document } = await readHolderPackage("session", person, hash, org);
  expect(document.issuer.toLowerCase()).toBe(
    "eip155:34348:" + WALLET_ISSUER.toLowerCase(),
  );
  expect(document.credentialSubject.id).toBe("did:pkh:eip155:34348:" + org);
  expect(await listHolderCredentialReferences("session", person, org)).toEqual([
    { hash, issuer: "myorgwallet", type: draft.type },
  ]);
  expect(await issueWalletCredential("session", "wallet", intent)).toEqual({
    hash,
  });
  expect(writes).toBe(1);
  expect(port.request).toHaveBeenCalledTimes(1);
});
it("refuses a different vault before signing and binds a publication to an organization handle", async () => {
  owner = person;
  await expect(
    issueWalletCredential("session", "wallet", intent),
  ).rejects.toThrow(/organization vault/);
  expect(port.signer).not.toHaveBeenCalled();
  expect(writes).toBe(0);
  const pub = {
    ...intent,
    action: "publish",
    hash: hash as Hex,
    ticket: "a".repeat(64),
  };
  expect(() =>
    parseWalletIntent(JSON.stringify({ ...pub, handle: "alice.me" })),
  ).toThrow();
  expect(
    parseWalletIntent(JSON.stringify({ ...pub, handle: "example.org" }))
      .holderOrg,
  ).toBe(org);
});

it("distinguishes a missing delivery grant from a failed status check before issuance", async () => {
  const fetchStatus = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        granted: true,
        current: true,
        deliveryGranted: false,
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true, deliveryGranted: true }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(
      Response.json({ error: "unavailable" }, { status: 503 }),
    );
  vi.stubGlobal("fetch", fetchStatus);
  expect(await organizationDeliveryEnabled(org)).toBe(false);
  expect(await organizationDeliveryEnabled(org)).toBe(true);
  await expect(organizationDeliveryEnabled(org)).rejects.toThrow(
    /could not check/,
  );
  await expect(organizationDeliveryEnabled(org)).rejects.toThrow(
    /could not check/,
  );
  expect(fetchStatus).toHaveBeenCalledWith(
    "/a2a/interactions/" + org + "/status",
    { cache: "no-store" },
  );
  expect(port.signer).not.toHaveBeenCalled();
  expect(port.request).not.toHaveBeenCalled();
});
