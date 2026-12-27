import {
  personalAssertion,
  publicationSkill,
} from "@ap-home/shared/myorgwallet-publication";
import { beforeEach, expect, it, vi } from "vitest";
import { recoverAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  credentialHash,
  signCredential,
  VC_CONTEXT_V2,
} from "@agenticprimitives/verifiable-credentials";
import {
  issueWalletCredential,
  listHolderCredentialReferences,
  listWalletCredentials,
  WALLET_ISSUER,
  signWalletPackage,
  parseWalletIntent,
  publishWalletAttestation,
  type WalletIntent,
} from "./myorgwallet-record";

const port = vi.hoisted(() => ({
  signer: vi.fn(),
  execute: vi.fn(),
  read: vi.fn(),
  verify: vi.fn(),
}));
vi.mock("../home/onboarding", () => ({ signHashFor: port.signer }));
vi.mock("../connect-client", () => ({ executeCalls: port.execute }));
vi.mock("viem", async (load) => ({
  ...(await load<typeof import("viem")>()),
  createPublicClient: () => ({
    getCode: async () => "0x6000",
    readContract: (r: {
      functionName: string;
      address: string;
      args: Hex[];
    }) =>
      r.functionName === "isValidSignature" ? port.verify(r) : port.read(r),
  }),
}));
const person = privateKeyToAccount(generatePrivateKey()),
  org = privateKeyToAccount(generatePrivateKey());
const intent: WalletIntent = {
  action: "issue",
  state: crypto.randomUUID(),
  person: person.address,
  org: org.address,
  issuer: "organization",
  type: "InsuranceCredential",
  statement: "Coverage reviewed.",
  validFrom: new Date().toISOString(),
};
let artifacts: any[];
let owner: string;
let landed: boolean;
beforeEach(() => {
  vi.clearAllMocks();
  artifacts = [];
  owner = person.address;
  landed = true;
  port.signer.mockImplementation(
    async (_via, sa) => (hash: Hex) =>
      (sa === WALLET_ISSUER ? org : person).sign({ hash }),
  );
  port.verify.mockImplementation(
    async ({ address, args: [hash, signature] }) =>
      (await recoverAddress({ hash, signature })).toLowerCase() ===
      (address.toLowerCase() === WALLET_ISSUER.toLowerCase()
        ? org.address
        : address
      ).toLowerCase()
        ? "0x1626ba7e"
        : "0xffffffff",
  );
  port.read.mockResolvedValue(false);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url, "https://home.test").searchParams.has("org")).toBe(
        false,
      );
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.org).toBeUndefined();
        expect(body.action).toBe("save-batch");
        artifacts = body.artifacts;
        return Response.json({
          ok: true,
          count: artifacts.length,
          vault: landed ? "landed" : "cache-only",
        });
      }
      return Response.json({
        owner,
        ownerKind: "person",
        source: landed ? "vault" : "cache",
        canSync: !landed,
        artifacts,
      });
    }),
  );
});
it("stores the signed VC privately and publishes only the registry assertion from the subject", async () => {
  const { hash } = await issueWalletCredential("session", "wallet", {
    ...intent,
    action: "import",
    ...(await signWalletPackage("issuer", "wallet", intent)),
  });
  const [artifact, auth] = artifacts;
  expect(auth.accessPolicy).toBe("private");
  expect(port.execute).not.toHaveBeenCalled();
  expect(artifact.accessPolicy).toBe("private");
  expect(artifact.id).toBe(hash.slice(2));
  const doc = JSON.parse(Buffer.from(artifact.bytesB64, "base64").toString());
  expect(credentialHash(doc)).toBe(hash);
  const ticket = "b".repeat(64);
  const pub = {
    ...intent,
    hash,
    action: "publish" as const,
    ticket,
    handle: "alice.me",
  };
  const assertion = personalAssertion({
    person: person.address,
    hash,
    type: doc.type.at(-1),
  });
  const vaultFetch = globalThis.fetch;
  const digest = ("0x" + "d".repeat(64)) as Hex;
  let published = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url !== "/wallet-agent/alice.me") return vaultFetch(url, init);
      const { id, params } = JSON.parse(String(init.body));
      const request = params.message.parts[0].data;
      expect(request.ticket).toBe(ticket);
      const done = { status: "published", uid: assertion.uid, hash };
      let data;
      if (request.step === "build") {
        expect(
          await recoverAddress({
            hash: assertion.digest,
            signature: request.consent,
          }),
        ).toBe(person.address);
        data = published
          ? done
          : {
              status: "signature-required",
              operation: "e".repeat(64),
              userOpHash: digest,
              userOp: {
                sender: person.address,
                nonce: "0",
                preVerificationGas: "0",
                initCode: "0x",
                callData: assertion.callData(request.consent),
              },
            };
      } else {
        expect(request.step).toBe("submit");
        expect(
          await recoverAddress({ hash: digest, signature: request.signature }),
        ).toBe(person.address);
        published = true;
        data = done;
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          message: {
            role: "ROLE_AGENT",
            parts: [
              {
                data: {
                  skill: publicationSkill,
                  person: person.address.toLowerCase(),
                  ...data,
                },
              },
            ],
          },
        },
      });
    }),
  );
  port.read.mockResolvedValue(digest);
  port.signer.mockClear();
  await expect(publishWalletAttestation("session", "wallet", {
    ...pub, publicationType: "OrganizationIdentityCredential",
  })).rejects.toThrow(/differs from the credential/);
  expect(port.signer).not.toHaveBeenCalled();
  const receipt = await publishWalletAttestation("session", "wallet", pub);
  expect(receipt.type).toBe(doc.type.at(-1));
  expect(port.signer.mock.calls.map((c) => c[1])).toEqual([person.address]);
  expect(receipt.uid).toBe(assertion.uid);
  expect((await publishWalletAttestation("session", "wallet", pub)).uid).toBe(
    receipt.uid,
  );
  expect(port.execute).not.toHaveBeenCalled();
  doc.credentialSubject.statement = "Changed";
  artifact.bytesB64 = Buffer.from(JSON.stringify(doc)).toString("base64");
  await expect(
    publishWalletAttestation("session", "wallet", pub),
  ).rejects.toThrow(/failed FaithNet verification/);
  expect(port.execute).not.toHaveBeenCalled();
});
it("rejects malformed input and a missing vault record before any signing", async () => {
  expect(() =>
    parseWalletIntent(JSON.stringify({ ...intent, state: "invalid" })),
  ).toThrow();
  expect(
    parseWalletIntent(
      JSON.stringify({ ...intent, issuer: "personal", org: org.address }),
    ).org,
  ).toBe(WALLET_ISSUER);
  await expect(
    publishWalletAttestation("session", "wallet", {
      ...intent,
      action: "publish",
      hash: "0x1234",
    }),
  ).rejects.toThrow(/not found/);
  expect(
    parseWalletIntent(
      JSON.stringify({
        ...intent,
        document: { credentialSubject: { statement: "A different statement" } },
      }),
    ).document,
  ).toBeUndefined();
  expect(port.signer).not.toHaveBeenCalled();
});
it("accepts an issuer-approved package for its holder without signing as the issuer again", async () => {
  const bundle = await signWalletPackage("issuer-session", "wallet", intent);
  port.signer.mockClear();
  const { hash } = await issueWalletCredential("holder-session", "wallet", {
    ...intent,
    action: "import",
    ...bundle,
  });
  expect(port.signer).not.toHaveBeenCalled();
  expect(
    await listHolderCredentialReferences("holder-session", person.address),
  ).toEqual([{ hash, type: intent.type, issuer: "myorgwallet" }]);
  await expect(
    issueWalletCredential("holder-session", "wallet", {
      ...intent,
      action: "import",
      ...bundle,
      issuerSignature: "0x01",
    }),
  ).rejects.toThrow();
  owner = org.address;
  await expect(
    issueWalletCredential("other", "wallet", {
      ...intent,
      action: "import",
      ...bundle,
    }),
  ).rejects.toThrow(/owns/);
  await expect(
    issueWalletCredential("other", "wallet", {
      ...intent,
      person: org.address,
      action: "import",
      ...bundle,
    }),
  ).rejects.toThrow(/verification/);
});
it("requires vault confirmation on save and on discovery", async () => {
  landed = false;
  await expect(
    issueWalletCredential("session", "wallet", {
      ...intent,
      action: "import",
      ...(await signWalletPackage("issuer", "wallet", intent)),
    }),
  ).rejects.toThrow(/confirm/);
  await expect(
    listHolderCredentialReferences("session", person.address),
  ).rejects.toThrow(/sync/);
});

it("keeps unavailable vault reads unknown and does not suggest an impossible sync", async () => {
  for (const artifacts of [[], [{ id: "cached" }]]) {
    vi.stubGlobal("fetch", async () => Response.json({
      owner: person.address, ownerKind: "person", source: "cache", canSync: false, artifacts,
    }));
    await expect(listHolderCredentialReferences("session", person.address)).rejects.toThrow(/check vault access/i);
  }
});

it("recovers a previous person-issued organization record for explicit reissuance", async () => {
  const legacy = await signCredential(
    {
      "@context": [VC_CONTEXT_V2],
      type: ["VerifiableCredential", "EvidenceCredential"],
      issuer: "eip155:34348:" + person.address.toLowerCase(),
      validFrom: intent.validFrom,
      credentialSubject: {
        id: "did:pkh:eip155:34348:" + org.address.toLowerCase(),
        statement: "The original statement",
        claims: { name: "Example" },
      },
    },
    {
      issuerAddress: person.address,
      verifyingContract: person.address,
      chainId: 34348,
      signDigest: (hash) => person.sign({ hash }),
    },
  );
  const hash = credentialHash(legacy);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      expect(new URL(url, "https://home.test").searchParams.get("org")).toBe(
        org.address,
      );
      return Response.json({
        owner: org.address,
        ownerKind: "org",
        artifacts: [
          {
            folder: "MyOrgWallet/Credentials",
            name: hash + ".json",
            id: hash.slice(2),
            accessPolicy: "private",
            bytesB64: Buffer.from(JSON.stringify(legacy)).toString("base64"),
          },
        ],
      });
    }),
  );
  expect(
    await listWalletCredentials("session", { ...intent, action: "browse" }),
  ).toEqual([
    {
      hash,
      type: "EvidenceCredential",
      issuer: "personal",
      statement: "The original statement",
      claims: { name: "Example" },
    },
  ]);
  expect(port.signer).not.toHaveBeenCalled();
});

it("takes a validation request from a validator who is not the organization, and refuses a malformed one", () => {
  const validator = privateKeyToAccount(generatePrivateKey()).address,
    org = privateKeyToAccount(generatePrivateKey()).address;
  const request = (over: object = {}, claims: object = {}) =>
    JSON.stringify({
      state: "a".repeat(32),
      person: validator,
      holderOrg: org,
      action: "validate",
      type: "ValidatedRegistrationCredential",
      statement: "Salt Exchange validated this registration.",
      validFrom: new Date().toISOString(),
      claims: {
        name: "First Responders",
        registrationNumber: "19871088654",
        registrationAuthority: "RA000599",
        jurisdiction: "US-CO",
        status: "Good Standing",
        asOf: "2026-12-09",
        verificationMethod: "ValidatedSecretaryOfStateRecord",
        validator: validator.toLowerCase(),
        validatorName: "Vera Vetter",
        validatedBy: "Salt Exchange",
        ...claims,
      },
      ...over,
    });
  expect(parseWalletIntent(request())).toMatchObject({
    action: "validate",
    holderOrg: org.toLowerCase(),
    type: "ValidatedRegistrationCredential",
    claims: { validatorName: "Vera Vetter" },
  });
  expect(
    parseWalletIntent(request({}, { claimCredential: "0x" + "a".repeat(64) })).claims?.claimCredential,
  ).toBe("0x" + "a".repeat(64));
  expect(() => parseWalletIntent(request({}, { claimCredential: "0x12" }))).toThrow();
  expect(() => parseWalletIntent(request({}, { validator: org.toLowerCase() }))).toThrow();
  expect(() => parseWalletIntent(request({ holderOrg: undefined }))).toThrow();
  expect(() => parseWalletIntent(request({ type: "StateRegistrationCredential" }))).toThrow();
  expect(() => parseWalletIntent(request({}, { verificationMethod: "SecretaryOfStateRecord" }))).toThrow();
});
