import { beforeEach, expect, it, vi } from "vitest";
import { decodeFunctionData, parseAbi, recoverAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { credentialHash } from "@agenticprimitives/verifiable-credentials";
import {
  associationAttestationDigest,
  CREDENTIAL_TYPE,
} from "@agenticprimitives/attestations";
import { CONTRACTS } from "./chain";
import {
  issueWalletCredential,
  walletCredentialReferences,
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
let artifact: any;
beforeEach(() => {
  vi.clearAllMocks();
  artifact = undefined;
  port.signer.mockImplementation(
    async (_via, sa) => (hash: Hex) =>
      (sa === org.address ? org : person).sign({ hash }),
  );
  port.verify.mockImplementation(
    async ({ address, args: [hash, signature] }) =>
      (await recoverAddress({ hash, signature })).toLowerCase() ===
      address.toLowerCase()
        ? "0x1626ba7e"
        : "0xffffffff",
  );
  port.read.mockResolvedValue(false);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url, "https://home.test").searchParams.get("org")).toBe(
        org.address,
      );
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.org).toBe(org.address);
        artifact = body.artifact;
        return Response.json({ ok: true, artifact });
      }
      return Response.json({
        owner: org.address,
        ownerKind: "org",
        artifacts: artifact ? [artifact] : [],
      });
    }),
  );
});
it("stores the signed VC privately and publishes only the registry assertion from the subject", async () => {
  const { hash } = await issueWalletCredential("session", "wallet", intent);
  expect(artifact.accessPolicy).toBe("private");
  expect(artifact.id).toBe(hash.slice(2));
  const doc = JSON.parse(Buffer.from(artifact.bytesB64, "base64").toString());
  expect(credentialHash(doc)).toBe(hash);
  port.execute.mockImplementation(async (sa, _sign, calls) => {
    expect(sa).toBe(person.address);
    expect(calls[0].to).toBe(CONTRACTS.attestationRegistry);
    const [r] = decodeFunctionData({ abi: ability, data: calls[0].data }).args;
    expect(r.subject).toBe(person.address);
    expect(r.issuer).toBe(org.address);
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
  const receipt = await publishWalletAttestation("session", "wallet", pub);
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
    parseWalletIntent(JSON.stringify({ ...intent, org: person.address })),
  ).toThrow();
  await expect(
    publishWalletAttestation("session", "wallet", {
      ...intent,
      action: "publish",
      hash: "0x1234",
    }),
  ).rejects.toThrow(/not found/);
  expect(port.signer).not.toHaveBeenCalled();
});

it("browses only verified private credentials and verifies signed imports again", async () => {
  const { listWalletCredentials } = await import("./myorgwallet-record");
  const { hash } = await issueWalletCredential("session", "wallet", intent);
  const signed = JSON.parse(
    Buffer.from(artifact.bytesB64, "base64").toString(),
  );
  const rows = await listWalletCredentials("session", intent);
  expect(walletCredentialReferences(rows)).toEqual([
    { hash, issuer: "organization", type: intent.type },
  ]);
  expect(rows).toEqual([
    {
      hash,
      issuer: "organization",
      type: intent.type,
      statement: intent.statement,
    },
  ]);
  const calls = port.signer.mock.calls.length;
  await issueWalletCredential("session", "wallet", {
    ...intent,
    action: "import",
    document: signed,
  });
  expect(port.signer).toHaveBeenCalledTimes(calls);
  expect(
    await listWalletCredentials("session", {
      ...intent,
      person: privateKeyToAccount(generatePrivateKey()).address,
    }),
  ).toEqual([]);
  artifact.accessPolicy = "public";
  expect(await listWalletCredentials("session", intent)).toEqual([]);
  artifact.accessPolicy = "private";
  signed.credentialSubject.statement = "Changed";
  artifact.bytesB64 = Buffer.from(JSON.stringify(signed)).toString("base64");
  await expect(listWalletCredentials("session", intent)).rejects.toThrow();
});

it("returns only references to signed credentials involving the individual from their own vault", async () => {
  const { listPersonalCredentialReferences } = await import(
    "./myorgwallet-record"
  );
  const { hash } = await issueWalletCredential("session", "wallet", intent);
  const signed = artifact;
  let owner = person.address;
  let source = "vault";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const p = new URL(url, "https://home.test").searchParams;
      expect(p.has("org")).toBe(false);
      return Response.json({
        ownerKind: "person",
        owner,
        source,
        artifacts: [signed],
      });
    }),
  );
  expect(
    await listPersonalCredentialReferences("session", person.address),
  ).toEqual([{ hash, type: intent.type }]);
  const other = privateKeyToAccount(generatePrivateKey()).address;
  await expect(
    listPersonalCredentialReferences("session", other),
  ).rejects.toThrow(/individual/);
  owner = other;
  expect(await listPersonalCredentialReferences("session", other)).toEqual([]);
  source = "cache";
  await expect(
    listPersonalCredentialReferences("session", other),
  ).rejects.toThrow(/vault sync/);
});
