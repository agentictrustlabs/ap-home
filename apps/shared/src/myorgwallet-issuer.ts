import {
  computeAttestationUid,
  associationAttestationDigest,
} from "@agenticprimitives/attestations";
import * as privacy from "@agenticprimitives/privacy-credentials";
import {
  canonicalize,
  createIssuerKeyResolver,
  verifySdJwtPresentation,
  type IssuerKeyFacetV1,
  type SignedIssuerKeyFacetV1,
} from "@agenticprimitives/privacy-credentials";
import {
  keccak256,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { classifiedSignatureVerifier } from "./classified-signature";
import { publicationAbi, publicationRegistry } from "./myorgwallet-publication";

export const orgIssuer = "0xdb2f1e360f7cd39eaf8031c9f7bd18a517d07fdb";
export const issuingWorkspace = "0xe2113f74181583c6bf13379c2dc201ecb9770c84";
export const statementVct = "MyOrgWalletStatement";
export const deliveryAudience = "https://www.faithnet.me/wallet-record";
// A VALIDATED REGISTRATION. A second party, the validator, checked an organization's Secretary of State registration
// and says so in a credential MyOrgWallet issues ABOUT the organization. The validator approves it with their own
// account; the organization never signs. Its subject is the organization, and its claims name the validator.
export const validationPurpose = "myorgwallet.validation.issue";
export const validatedRegistrationType = "ValidatedRegistrationCredential";
export const validationMethod = "ValidatedSecretaryOfStateRecord";
/** The Salt Exchange governing organization (whitelabel `saltexchange.partnerProgram.governor`). It records who its
 *  vetters are; a validator must hold the role `vetter` there. */
export const saltExchangeGovernor = "0x146295f679bc52b92ce26bfdcca23bbca8de68a8";
export const validatorRole = "vetter";
/** What an organization keeps of a credential delivered to it: `credential.received:<hash>` in its own vault. */
export const RECEIVED_CREDENTIAL_PREFIX = "credential.received:";
export const RECEIVED_CREDENTIAL_TYPE = "ap.credential-received.v1";
export type ReceivedCredentialV1 = {
  type: typeof RECEIVED_CREDENTIAL_TYPE;
  hash: Hex;
  envelope: string;
  binding: SignedIssuerKeyFacetV1;
  salt: Hex;
  delivery: string;
  receivedAt: string;
  validator: string;
};
/** Why a draft is not a validated registration, or null. `validator`, when given, must be the one the claims name. */
export function validationDraftProblem(
  draft: WorkspaceDraft | undefined,
  validator?: string,
): string | null {
  const c = draft?.claims;
  if (!draft || draft.type !== validatedRegistrationType || !c)
    return "This is not a validated registration.";
  if (c.verificationMethod !== validationMethod)
    return "A validated registration names how it was checked.";
  if (!/^0x[0-9a-f]{40}$/.test(c.validator ?? ""))
    return "A validated registration names its validator.";
  if (validator !== undefined && c.validator !== validator.toLowerCase())
    return "The validator named in the claims is not the one who approved.";
  if (
    ["name", "registrationNumber", "registrationAuthority", "validatorName", "validatedBy"].some(
      (k) => typeof c[k] !== "string" || !c[k]!.trim(),
    )
  )
    return "A validated registration names the organization, its registration and its validator.";
  // The organization's own claim credential, when the asking app saw it. A claim made elsewhere has no hash here.
  if (c.claimCredential !== undefined && !/^0x[0-9a-f]{64}$/.test(c.claimCredential))
    return "The claim credential hash is malformed.";
  return null;
}
export type WorkspaceDraft = {
  type: string;
  statement: string;
  validFrom: string;
  claims: Record<string, string>;
};
export type WorkspaceCredential = {
  sdJwt: string;
  delivery: string;
  binding: SignedIssuerKeyFacetV1;
  salt: Hex;
};
export const workspaceHash = (sdJwt: string) => keccak256(toBytes(sdJwt));
export function assertFacetScope(
  facet: IssuerKeyFacetV1 & { workspaceAgent?: string },
) {
  const jwk = facet.publicKeyJwk;
  if (
    facet.type !== "IssuerKeyFacetV1" ||
    facet.subjectAgent !== orgIssuer ||
    facet.workspaceAgent !== issuingWorkspace ||
    facet.suite !== "es256-sd-jwt" ||
    !/^issuer-key:myorgwallet-app\.workspace:[A-Za-z0-9_-]{43}$/.test(
      facet.keyId,
    ) ||
    canonicalize(facet.credentialTypes) !== canonicalize([statementVct]) ||
    !jwk ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    jwk.d !== undefined ||
    ![jwk.x, jwk.y].every(
      (s) => typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s),
    )
  )
    throw Error(
      "Unexpected MyOrgWallet issuing key, workspace or credential scope.",
    );
}
export function facetAssociation(hash: Hex) {
  const fields = {
    issuer: orgIssuer as Address,
    subject: orgIssuer as Address,
    credentialType: keccak256(toBytes("issuer-key-facet")),
    schemaId: keccak256(toBytes("ap.issuer-key-facet.v1")),
    credentialHash: hash,
    offchainCredentialStatusList: zeroHash,
  };
  const salt = BigInt(hash);
  return {
    fields,
    salt,
    uid: computeAttestationUid({
      ...fields,
      salt,
      refUID: zeroHash,
      party2: zeroAddress,
    }),
    digest: associationAttestationDigest({
      ...fields,
      chainId: 34348n,
      verifyingContract: publicationRegistry,
    }),
  };
}
export async function liveBinding(
  binding: SignedIssuerKeyFacetV1,
  client: PublicClient,
) {
  assertFacetScope(binding.facet);
  if ((await client.getChainId()) !== 34348)
    throw Error("Unexpected issuer registry chain.");
  const verifier = classifiedSignatureVerifier(client);
  const resolve = createIssuerKeyResolver(async () => binding, {
    verifySaSignature: ({ signer, facetHash, signature }) =>
      verifier.verifyHash({
        address: signer,
        hash: ("0x" + facetHash.slice(7)) as Hex,
        signature,
      }),
    checkAttestation: async ({ facetHash }) => {
      const { uid, fields } = facetAssociation(
        ("0x" + facetHash.slice(7)) as Hex,
      );
      const read = {
        abi: publicationAbi,
        address: publicationRegistry,
        args: [uid] as const,
        blockNumber: await client.getBlockNumber({ cacheTime: 0 }),
      };
      if (!(await client.readContract({ ...read, functionName: "isValid" })))
        return false;
      const row = await client.readContract({
        ...read,
        functionName: "getAttestation",
      });
      return (
        row.uid === uid &&
        row.issuer.toLowerCase() === orgIssuer &&
        row.subject.toLowerCase() === orgIssuer &&
        row.schemaId === fields.schemaId &&
        row.credentialHash === fields.credentialHash &&
        row.credentialType === fields.credentialType &&
        row.offchainCredentialStatusList === zeroHash
      );
    },
  });
  return resolve;
}
type VerificationInput = Parameters<typeof verifySdJwtPresentation>[0];
type ReceiptReader = (input: VerificationInput) => Promise<{
  deliveryVerified: boolean;
  claims?: Record<string, unknown>;
}>;

// Older pinned clients expose only the original full verifier. Never retry a
// failed receipt verification through a different verifier.
async function readDelivery(input: VerificationInput) {
  const read: ReceiptReader | undefined = Reflect.get(privacy, "verifyStoredSdJwtDelivery");
  if (read === undefined) return verifySdJwtPresentation(input);
  const receipt = await read(input);
  return { valid: receipt.deliveryVerified === true, claims: receipt.claims };
}

/** Existing vault record. Publication still needs its own live smart-account approval. */
export function verifyWorkspaceCredential(bundle: WorkspaceCredential, person: Address, hash: Hex, client: PublicClient) {
  return checkWorkspace(bundle, person, hash, client, readDelivery);
}

// Remove once all consumers require the freshness-aware package. The currently
// pinned holder signs an ISO timestamp. Only inspect it after the full verifier
// has authenticated the exact presentation, and only to narrow acceptance.
async function readFreshDelivery(input: VerificationInput) {
  const result = await verifySdJwtPresentation(input);
  if (!result.valid || Reflect.has(privacy, "verifyStoredSdJwtDelivery")) return result;
  const payload = input.presentation.split("~").at(-1)?.split(".")[1];
  if (!payload) throw Error("Missing holder proof.");
  const { iat } = JSON.parse(new TextDecoder().decode(privacy.b64uDecode(payload)));
  const time = typeof iat === "number" && Number.isSafeInteger(iat) ? iat * 1000
    : typeof iat === "string" ? Date.parse(iat) : NaN;
  const age = Date.now() - time;
  if (!Number.isFinite(time) || (typeof iat === "string" && new Date(time).toISOString() !== iat) ||
      age > 300000 || age < -30000) throw Error("A recent holder proof is required.");
  return result;
}

/** New issuance or network delivery must pass the live presentation verifier. */
export function verifyFreshWorkspaceCredential(bundle: WorkspaceCredential, person: Address, hash: Hex, client: PublicClient) {
  return checkWorkspace(bundle, person, hash, client, readFreshDelivery);
}

async function checkWorkspace(
  bundle: WorkspaceCredential,
  person: Address,
  hash: Hex,
  client: PublicClient,
  verify: typeof readDelivery,
) {
  if (
    !bundle ||
    typeof bundle.sdJwt !== "string" ||
    !bundle.sdJwt.endsWith("~") ||
    workspaceHash(bundle.sdJwt) !== hash ||
    !bundle.delivery?.startsWith(bundle.sdJwt) ||
    !/^0x[0-9a-f]{64}$/.test(bundle.salt)
  )
    throw Error(
      "The stored workspace credential differs from the requested hash.",
    );
  // This saved presentation proves delivery to the issuing request's key. Each new public act requires the person's live smart-account approval.
  const verified = await verify({
    presentation: bundle.delivery,
    audience: deliveryAudience,
    nonce: hash,
    requestedClaims: ["draft", "subject"],
    credentialTypes: [statementVct],
    acceptedIssuers: [orgIssuer],
    resolveIssuerKey: await liveBinding(bundle.binding, client),
  });
  const draft = verified.claims?.draft as WorkspaceDraft | undefined;
  if (
    !verified.valid ||
    verified.claims?.subject !==
      keccak256(toBytes(person.toLowerCase() + "/" + bundle.salt)) ||
    !draft ||
    !/^[A-Z][A-Za-z0-9]{0,48}Credential$/.test(draft.type) ||
    typeof draft.statement !== "string" ||
    typeof draft.validFrom !== "string"
  )
    throw Error(
      "The workspace issuer signature or the credential subject failed verification.",
    );
  return draft;
}
