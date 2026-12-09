import { describe, it, expect } from "vitest";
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
  validationDraftProblem,
  workspaceHash,
} from "@ap-home/shared/myorgwallet-issuer";
import { receiveCredential, RECEIVED_CREDENTIALS_CAP } from "../../src/credential-receive.js";

const org = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const validator = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const claims = {
  name: "First Responders", registrationNumber: "19871088654", registrationAuthority: "RA000599", jurisdiction: "US-CO",
  status: "Good Standing", asOf: "2026-12-09", verificationMethod: "ValidatedSecretaryOfStateRecord",
  validator, validatorName: "Vera Vetter", validatedBy: "Salt Exchange",
};
async function issued(subjectOf: string, draft: object) {
  const custodian = privateKeyToAccount(generatePrivateKey()),
    workspace = await generateEs256KeyPair(),
    device = await generateEs256KeyPair();
  const facet = {
    type: "IssuerKeyFacetV1" as const, subjectAgent: orgIssuer, workspaceAgent: issuingWorkspace,
    credentialTypes: [statementVct], suite: "es256-sd-jwt" as const,
    keyId: "issuer-key:myorgwallet-app.workspace:" + "a".repeat(43), publicKeyJwk: workspace.publicKeyJwk,
    validFrom: new Date(Date.now() - 10000).toISOString(), validUntil: new Date(Date.now() + 60000).toISOString(),
  };
  const facetHash = await computeFacetHash(facet), digest = ("0x" + facetHash.slice(7)) as Hex;
  const binding = { facet, facetHash, signature: await custodian.sign({ hash: digest }) };
  const grant = facetAssociation(digest);
  const client = {
    getChainId: async () => 34348, getBlockNumber: async () => 42n, getCode: async () => "0x6000",
    readContract: async ({ functionName, args, address }: any) => {
      if (functionName === "isValidSignature")
        return address === orgIssuer && (await recoverAddress({ hash: args[0], signature: args[1] })) === custodian.address ? "0x1626ba7e" : "0xffffffff";
      return functionName === "isValid" ? true : { ...grant.fields, uid: grant.uid };
    },
  } as never;
  const salt = ("0x" + "c".repeat(64)) as Hex;
  const sdJwt = await issueSdJwt({
    issuer: "eip155:34348:" + orgIssuer, keyId: facet.keyId, vct: statementVct, holderPublicKeyJwk: device.publicKeyJwk,
    sdClaims: { subject: keccak256(toBytes(subjectOf + "/" + salt)), draft },
    sign: es256Signer(workspace.privateKeyJwk),
  });
  const delivery = await presentSdJwt({ sdJwt, discloseClaims: ["subject", "draft"], audience: deliveryAudience, nonce: workspaceHash(sdJwt), holderSign: es256Signer(device.privateKeyJwk) });
  return { client, body: { sdJwt, delivery, salt, binding } };
}
const draft = (over: object = {}, type = "ValidatedRegistrationCredential") => ({ type, statement: "Salt Exchange validated this registration.", validFrom: new Date().toISOString(), claims: { ...claims, ...over } });
function shelf(initial: string[] = []) {
  const kept = new Map<string, unknown>(initial.map((t) => [t, {}]));
  return { kept, list: async () => [...kept.keys()], write: async (t: string, r: unknown) => { kept.set(t, r); } };
}

describe("an organization receives a validated registration", () => {
  it("keeps a genuine one about itself, once, naming its validator", async () => {
    const { client, body } = await issued(org, draft());
    const s = shelf();
    const deps = { client, ...s, roleOf: async (v: string) => (v === validator ? "vetter" : null) };
    const first = await receiveCredential(deps, org, body);
    expect(first).toMatchObject({ status: 200, body: { ok: true, received: true, hash: workspaceHash(body.sdJwt) } });
    const record = s.kept.get("credential.received:" + workspaceHash(body.sdJwt)) as Record<string, unknown>;
    expect(record).toMatchObject({ type: "ap.credential-received.v1", envelope: body.sdJwt, validator, salt: body.salt });
    expect((await receiveCredential(deps, org, body)).body).toMatchObject({ ok: true, received: false });
    expect(s.kept.size).toBe(1);
  });
  it("refuses one about another organization, another kind of credential, or an unrecorded validator", async () => {
    const vetter = async () => "vetter";
    const other = await issued(validator, draft());
    expect((await receiveCredential({ client: other.client, ...shelf(), roleOf: vetter }, org, other.body)).status).toBe(403);
    const plain = await issued(org, draft({}, "StateRegistrationCredential"));
    expect((await receiveCredential({ client: plain.client, ...shelf(), roleOf: vetter }, org, plain.body)).status).toBe(403);
    const good = await issued(org, draft());
    const s = shelf();
    expect((await receiveCredential({ client: good.client, ...s, roleOf: async () => "member" }, org, good.body)).status).toBe(403);
    expect((await receiveCredential({ client: good.client, ...s, roleOf: async () => { throw Error("down"); } }, org, good.body)).status).toBe(403);
    expect((await receiveCredential({ client: good.client, ...s, roleOf: vetter }, org, { ...good.body, sdJwt: good.body.sdJwt + "x" })).status).toBe(403);
    expect(s.kept.size).toBe(0);
  });
  it("refuses when the shelf is full", async () => {
    const { client, body } = await issued(org, draft());
    const s = shelf(Array.from({ length: RECEIVED_CREDENTIALS_CAP }, (_, i) => "credential.received:0x" + String(i).padStart(64, "0")));
    expect((await receiveCredential({ client, ...s, roleOf: async () => "vetter" }, org, body)).status).toBe(409);
  });
});
describe("a validated registration draft", () => {
  it("takes the claim credential hash when present and well formed, and does without it", () => {
    expect(validationDraftProblem(draft(), validator)).toBeNull();
    expect(validationDraftProblem(draft({ claimCredential: "0x" + "a".repeat(64) }), validator)).toBeNull();
    expect(validationDraftProblem(draft({ claimCredential: "0x12" }), validator)).toMatch(/malformed/);
    expect(validationDraftProblem(draft(), org)).toMatch(/not the one who approved/);
    expect(validationDraftProblem(draft({ verificationMethod: "SecretaryOfStateRecord" }))).not.toBeNull();
  });
});
