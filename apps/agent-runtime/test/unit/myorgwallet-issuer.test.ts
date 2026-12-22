import { it, expect, vi } from "vitest";
import {
  computeFacetHash,
  es256Signer,
  generateEs256KeyPair,
  issueSdJwt,
  presentSdJwt,
} from "@agenticprimitives/privacy-credentials";
import { keccak256, toBytes, recoverAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  deliveryAudience,
  facetAssociation,
  issuingWorkspace,
  orgIssuer,
  statementVct,
  verifyWorkspaceCredential,
  verifyFreshWorkspaceCredential,
  workspaceHash,
} from "@ap-home/shared/myorgwallet-issuer";
it("verifies the workspace signature through the organization’s live, scoped grant and binds the statement to its holder", async () => {
  const custodian = privateKeyToAccount(generatePrivateKey()),
    holder = privateKeyToAccount(generatePrivateKey()),
    workspace = await generateEs256KeyPair(),
    device = await generateEs256KeyPair();
  const facet = {
    type: "IssuerKeyFacetV1" as const,
    subjectAgent: orgIssuer,
    workspaceAgent: issuingWorkspace,
    credentialTypes: [statementVct],
    suite: "es256-sd-jwt" as const,
    keyId: "issuer-key:myorgwallet-app.workspace:" + "a".repeat(43),
    publicKeyJwk: workspace.publicKeyJwk,
    validFrom: new Date(Date.now() - 10000).toISOString(),
    validUntil: new Date(Date.now() + 3600000).toISOString(),
  };
  const facetHash = await computeFacetHash(facet),
    digest = ("0x" + facetHash.slice(7)) as Hex;
  const binding = {
    facet,
    facetHash,
    signature: await custodian.sign({ hash: digest }),
  };
  const grant = facetAssociation(digest);
  let live = true;
  const chain = {
    getChainId: async () => 34348,
    getBlockNumber: async () => 42n,
    getCode: async () => "0x6000",
    readContract: async ({ functionName, args, address }: any) => {
      if (functionName === "isValidSignature")
        return address === orgIssuer &&
          (await recoverAddress({ hash: args[0], signature: args[1] })) ===
            custodian.address
          ? "0x1626ba7e"
          : "0xffffffff";
      expect(args[0]).toBe(grant.uid);
      return functionName === "isValid"
        ? live
        : { ...grant.fields, uid: grant.uid };
    },
  } as never;
  const salt = ("0x" + "c".repeat(64)) as Hex,
    draft = {
      type: "EvidenceCredential",
      statement: "Holder-provided evidence.",
      validFrom: new Date().toISOString(),
      claims: {},
    };
  const sdJwt = await issueSdJwt({
    issuer: "eip155:34348:" + orgIssuer,
    keyId: facet.keyId,
    vct: statementVct,
    holderPublicKeyJwk: device.publicKeyJwk,
    sdClaims: {
      subject: keccak256(toBytes(holder.address.toLowerCase() + "/" + salt)),
      draft,
    },
    sign: es256Signer(workspace.privateKeyJwk),
  });
  const hash = workspaceHash(sdJwt);
  const delivery = await presentSdJwt({
    sdJwt,
    discloseClaims: ["subject", "draft"],
    audience: deliveryAudience,
    nonce: hash,
    holderSign: es256Signer(device.privateKeyJwk),
  });
  const bundle = { sdJwt, delivery, salt, binding };
  expect(
    await verifyWorkspaceCredential(bundle, holder.address, hash, chain),
  ).toEqual(draft);
  await expect(
    verifyWorkspaceCredential(bundle, custodian.address, hash, chain),
  ).rejects.toThrow();
  expect(await verifyFreshWorkspaceCredential(bundle, holder.address, hash, chain)).toEqual(draft);
  const time = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(time + 600000);
    expect(await verifyWorkspaceCredential(bundle, holder.address, hash, chain)).toEqual(draft);
    await expect(verifyFreshWorkspaceCredential(bundle, holder.address, hash, chain)).rejects.toThrow();
    vi.setSystemTime(time + 7200000);
    await expect(verifyWorkspaceCredential(bundle, holder.address, hash, chain)).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
  live = false;
  await expect(
    verifyWorkspaceCredential(bundle, holder.address, hash, chain),
  ).rejects.toThrow();
});
