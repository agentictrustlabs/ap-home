import { WorkerEntrypoint } from "cloudflare:workers";
import {
  canonicalize,
  issueSdJwt,
  type SignedIssuerKeyFacetV1,
} from "@agenticprimitives/privacy-credentials";
import { createEs256EvidenceMinter } from "@agenticprimitives/delegation";
import { requiredRuntimeStore, type RuntimeAuditEnv } from "./audit-d1.js";
import { mintAuditedIssuanceEvidence } from "./credential-issuance-audit.js";
import { classifiedSignatureVerifier } from "@ap-home/shared/classified-signature";
import {
  issuingWorkspace,
  orgIssuer,
  statementVct,
  liveBinding,
  saltExchangeGovernor,
  validationDraftProblem,
  validationPurpose,
  validatorRole,
  type WorkspaceDraft,
} from "@ap-home/shared/myorgwallet-issuer";
import { internalHeaders, type InternalMarkerEnv } from "./internal-marker.js";
import {
  createPublicClient,
  http,
  isAddress,
  keccak256,
  sha256,
  toBytes,
  type Hex,
} from "viem";

type Env = RuntimeAuditEnv & {
  INTERACTIONS?: DurableObjectNamespace;
  RPC_URL: string;
  CHAIN_ID: string;
  ISSUANCE_EVIDENCE_ES256_KEY?: string;
  ISSUANCE_EVIDENCE_ISSUER?: string;
  ISSUANCE_EVIDENCE_AUDIENCE?: string;
};
type Approval = {
  purpose: string;
  chainId: number;
  workspace: string;
  issuer: string;
  person: Hex;
  salt: Hex;
  expires: number;
  holderKey: JsonWebKey;
  draft: WorkspaceDraft;
};
type ValidationApproval = Approval & { validator: Hex };
/** What an organization's own object records of one member: the role on their membership, or null. Null also when the
 *  object could not be asked, so a caller that requires a role refuses. */
export async function recordedRoleAt(
  env: InternalMarkerEnv & { INTERACTIONS?: DurableObjectNamespace },
  org: string,
  member: string,
): Promise<string | null> {
  if (!env.INTERACTIONS) return null;
  const stub = env.INTERACTIONS.get(env.INTERACTIONS.idFromName(org.toLowerCase()));
  const resp = await stub.fetch(
    new Request(`https://do/interactions/${org.toLowerCase()}/internal.member.role`, {
      method: "POST",
      headers: internalHeaders(env, { "content-type": "application/json" }),
      body: JSON.stringify({ member: member.toLowerCase() }),
    }),
  );
  const out = (await resp.json().catch(() => null)) as {
    ok?: boolean;
    ended?: boolean;
    membership?: { roleAssignment?: { assignedRole?: unknown } } | null;
  } | null;
  const role = out?.membership?.roleAssignment?.assignedRole;
  return resp.ok && out?.ok === true && !out.ended && typeof role === "string"
    ? role
    : null;
}
export class MyOrgWalletIssuance extends WorkerEntrypoint<Env> {
  // Named service binding. The estate creates the release for a reconstructed SD-JWT. The workspace's AKCS key signs it.
  async prepare(
    approval: Approval,
    signature: Hex,
    binding: SignedIssuerKeyFacetV1,
  ) {
    return this.build(approval, "myorgwallet.credential.issue", approval?.person, signature, binding);
  }
  // A VALIDATED REGISTRATION: the validator approves, the organization is the subject. The validator must be recorded
  // as a vetter by the Salt Exchange governing organization, asked of that organization's own object.
  async prepareValidation(
    approval: ValidationApproval,
    signature: Hex,
    binding: SignedIssuerKeyFacetV1,
  ) {
    const validator = approval?.validator;
    if (
      !isAddress(validator) ||
      validator !== validator.toLowerCase() ||
      !isAddress(approval.person) ||
      validator === approval.person.toLowerCase()
    )
      throw Error("Invalid validation request.");
    const problem = validationDraftProblem(approval.draft, validator);
    if (problem) throw Error(problem);
    if ((await recordedRoleAt(this.env, saltExchangeGovernor, validator)) !== validatorRole)
      throw Error("Salt Exchange does not record this person as a vetter.");
    return this.build(approval, validationPurpose, validator, signature, binding);
  }
  /** `approver` is the account whose signature over the approval is required: the holder, or the validator. */
  private async build(
    approval: Approval,
    purpose: string,
    approver: Hex,
    signature: Hex,
    binding: SignedIssuerKeyFacetV1,
  ) {
    if (
      Number(this.env.CHAIN_ID) !== 34348 ||
      approval?.purpose !== purpose ||
      approval.chainId !== 34348 ||
      approval.workspace !== issuingWorkspace ||
      approval.issuer !== orgIssuer ||
      !isAddress(approval.person) ||
      !Number.isSafeInteger(approval.expires) ||
      approval.expires <= Date.now() / 1000 ||
      approval.expires > Date.now() / 1000 + 650 ||
      !/^0x[0-9a-f]{64}$/.test(approval.salt)
    )
      throw Error("Invalid issuance request.");
    const { type, statement, claims, validFrom } = approval.draft;
    if (
      !/^[A-Z][A-Za-z0-9]{0,48}Credential$/.test(type) ||
      typeof statement !== "string" ||
      !statement.trim() ||
      statement.length > 2000 ||
      !Number.isFinite(Date.parse(validFrom)) ||
      !claims ||
      typeof claims !== "object" ||
      Array.isArray(claims) ||
      Object.keys(claims).length > 12 ||
      Object.entries(claims).some(
        ([k, v]) =>
          !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k) ||
          typeof v !== "string" ||
          v.length > 300,
      )
    )
      throw Error("Invalid issuance claims.");
    const { kty, crv, x, y } = approval.holderKey;
    if (
      kty !== "EC" ||
      crv !== "P-256" ||
      ![x, y].every(
        (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v),
      )
    )
      throw Error("Invalid holder key.");
    const jwk = { kty, crv, x: x!, y: y! };
    await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const client = createPublicClient({ transport: http(this.env.RPC_URL) });
    if (
      !(await classifiedSignatureVerifier(client).verifyHash({
        address: approver,
        hash: keccak256(toBytes(canonicalize(approval))),
        signature,
      }))
    )
      throw Error(approver === approval.person ? "Invalid holder approval." : "Invalid validator approval.");
    const grant = await (
      await liveBinding(binding, client)
    )(binding.facet.keyId);
    if (!grant.ok) throw Error("Invalid organization issuer authorization.");
    const {
      ISSUANCE_EVIDENCE_ES256_KEY: key,
      ISSUANCE_EVIDENCE_ISSUER: issuer,
      ISSUANCE_EVIDENCE_AUDIENCE: audience,
    } = this.env;
    if (!key || !issuer || !audience)
      throw Error("Estate issuance evidence unavailable.");
    const minter = createEs256EvidenceMinter({
      privateKeyHex: key,
      issuer,
      audience,
    });
    const subject = keccak256(
      toBytes(approval.person.toLowerCase() + "/" + approval.salt),
    );
    let input = "",
      evidenceToken = "";
    const envelope = await issueSdJwt({
      issuer: "eip155:34348:" + orgIssuer,
      keyId: grant.facet.keyId,
      vct: statementVct,
      holderPublicKeyJwk: jwk,
      plainClaims: {
        "@context": [
          "https://www.w3.org/ns/credentials/v2",
          {
            MyOrgWalletStatement:
              "https://skills.demo/myorgwallet#MyOrgWalletStatement",
          },
        ],
        type: ["VerifiableCredential", statementVct],
        issuer: "did:pkh:eip155:34348:" + orgIssuer,
        credentialSubject: {
          id: "https://www.faithnet.me/.well-known/genid/" + subject.slice(2),
        },
        iat: Math.floor(Date.now() / 1000),
      },
      sdClaims: { subject, draft: { type, statement, claims, validFrom } },
      sign: async (bytes) => {
        input = new TextDecoder().decode(bytes);
        evidenceToken = await mintAuditedIssuanceEvidence(requiredRuntimeStore(this.env), () => minter, orgIssuer, {
          digest: sha256(bytes),
          issuer_key_id: grant.facet.keyId,
          credential_type: statementVct,
        });
        return "unsigned";
      },
    });
    const suffix = envelope.slice((input + ".unsigned").length);
    if (
      !input ||
      !evidenceToken ||
      !suffix.startsWith("~") ||
      !suffix.endsWith("~")
    )
      throw Error("Could not prepare the credential.");
    return { input, evidenceToken, suffix };
  }
}
