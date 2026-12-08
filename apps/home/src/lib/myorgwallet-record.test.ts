import { beforeEach, expect, it, vi } from "vitest";
import { decodeFunctionData, parseAbi, recoverAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  credentialHash,
  signCredential,
  VC_CONTEXT_V2,
} from "@agenticprimitives/verifiable-credentials";
import {
  associationAttestationDigest,
  CREDENTIAL_TYPE,
} from "@agenticprimitives/attestations";
import { CONTRACTS } from "./chain";
import {
  issueWalletCredential,
  listPersonalCredentialReferences,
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
const ability = parseAbi([
  "function assertAssociation((bytes32 schemaId,bytes32 credentialType,bytes32 credentialHash,bytes32 offchainCredentialStatusList,address subject,address issuer,bytes issuerSignature,uint256 salt) req) returns (bytes32)",
]);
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
        artifacts,
      });
    }),
  );
});
it("stores the signed VC privately and publishes only the registry assertion from the subject", async () => {
  const { hash } = await issueWalletCredential("session", "wallet", intent);
  const [artifact, auth] = artifacts;
  expect(auth.accessPolicy).toBe("private");
  expect(port.execute).not.toHaveBeenCalled();
  expect(artifact.accessPolicy).toBe("private");
  expect(artifact.id).toBe(hash.slice(2));
  const doc = JSON.parse(Buffer.from(artifact.bytesB64, "base64").toString());
  expect(credentialHash(doc)).toBe(hash);
  port.execute.mockImplementation(async (sa, _sign, calls) => {
    expect(sa).toBe(person.address);
    expect(calls[0].to).toBe(CONTRACTS.attestationRegistry);
    const [r] = decodeFunctionData({ abi: ability, data: calls[0].data }).args;
    expect(r.subject).toBe(person.address);
    expect(r.issuer.toLowerCase()).toBe(WALLET_ISSUER.toLowerCase());
    expect(r.credentialHash).toBe(hash);
    expect(r.credentialType).toBe(CREDENTIAL_TYPE.Evidence);
    const digest = associationAttestationDigest({
      ...r,
      chainId: 34348n,
      verifyingContract: CONTRACTS.attestationRegistry,
    });
    expect(
      await recoverAddress({ hash: digest, signature: r.issuerSignature }),
    ).toBe(org.address);
    port.read.mockImplementation(async ({ functionName, args }) =>
      functionName === "isValid" ? true : { ...r, uid: args[0] },
    );
    return { ok: true };
  });
  const pub = { ...intent, hash, action: "publish" as const };
  port.signer.mockClear();
  const receipt = await publishWalletAttestation("session", "wallet", pub);
  expect(port.signer.mock.calls.map((c) => c[1])).toEqual([person.address]);
  expect(receipt.uid).toMatch(/^0x[0-9a-f]{64}$/);
  expect((await publishWalletAttestation("session", "wallet", pub)).uid).toBe(
    receipt.uid,
  );
  expect(port.execute).toHaveBeenCalledTimes(1);
  doc.credentialSubject.statement = "Changed";
  artifact.bytesB64 = Buffer.from(JSON.stringify(doc)).toString("base64");
  await expect(
    publishWalletAttestation("session", "wallet", pub),
  ).rejects.toThrow(/failed FaithNet verification/);
  expect(port.execute).toHaveBeenCalledTimes(1);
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
    await listPersonalCredentialReferences("holder-session", person.address),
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
    issueWalletCredential("session", "wallet", intent),
  ).rejects.toThrow(/confirm/);
  await expect(
    listPersonalCredentialReferences("session", person.address),
  ).rejects.toThrow(/sync/);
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
