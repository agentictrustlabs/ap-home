import {
  associationAttestationDigest,
  CREDENTIAL_TYPE,
} from "@agenticprimitives/attestations";
import {
  credentialHash,
  signCredential,
  verifyCredential,
  VC_CONTEXT_V2,
  type VerifiableCredential,
} from "@agenticprimitives/verifiable-credentials";
import {
  createPublicClient,
  http,
  isAddress,
  keccak256,
  toBytes,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { CHAIN, CHAIN_ID, CONTRACTS } from "./chain";
import { classifiedSignatureVerifier } from "@ap-home/shared/classified-signature";
import { canonicalize } from "@agenticprimitives/privacy-credentials";
import {
  validatedRegistrationType,
  validationDraftProblem,
  verifyWorkspaceCredential,
  workspaceHash,
  type WorkspaceCredential,
} from "@ap-home/shared/myorgwallet-issuer";
import {
  requestWorkspaceCredential,
  requestWorkspaceValidation,
} from "./myorgwallet-workspace";
import {
  entryPointAbi,
  type PackedUserOperation,
} from "@agenticprimitives/agent-account";
import {
  personalAssertion,
  publicationSkill,
  publicationRegistry,
} from "@ap-home/shared/myorgwallet-publication";
import { signHashFor, type Via } from "../home/onboarding";

export const WALLET_ISSUER =
  "0xdb2f1e360F7CD39EaF8031c9f7Bd18a517d07fDB" as const;
const authorizationFolder = "MyOrgWallet/PublicationAuthorizations";
const folder = "MyOrgWallet/Credentials";
const deliveryFolder = "MyOrgWallet/IssuerBindings";
const envelopePrefix = "data:application/vc+sd-jwt,";
const deliveryId = (hash: Hex) =>
  keccak256(toBytes("myorgwallet/delivery/" + hash)).slice(2);
export type WalletIntent = {
  action:
    | "issue"
    // The badge for how the person signed in to Home: a verified email address, or a Google account.
    | "signin"
    | "linkedin"
    | "google"
    | "email"
    | "phone"
    | "publish"
    | "browse"
    | "import"
    | "authorize-workspace"
    | "issuer-review"
    | "personal"
    // A second party validates an organization's registration: `person` is the validator, `holderOrg` the subject.
    | "validate";
  holderOrg?: Address;
  outcome?: "ready" | "cancelled" | "failed";
  /** A sign-in badge the app asks Home to save without a further click, when the session can sign unprompted. */
  auto?: boolean;
  publicationType?: string;
  ticket?: string;
  handle?: string;
  issuerSignature?: Hex;
  document?: VerifiableCredential;
  state: string;
  person: Address;
  org: Address;
  issuer: "personal" | "organization";
  type: string;
  statement: string;
  validFrom: string;
  hash?: Hex;
  claims?: Record<string, string>;
};
export function parseWalletIntent(raw: string): WalletIntent {
  const p = JSON.parse(raw);
  if (
    CHAIN_ID !== 34348 ||
    !p ||
    ![
      "issue",
      "signin",
      "linkedin",
      "google",
      "email",
      "phone",
      "publish",
      "browse",
      "import",
      "authorize-workspace",
      "issuer-review",
      "personal",
      "validate",
    ].includes(p.action) ||
    !isAddress(p.person) ||
    (p.holderOrg !== undefined &&
      (!["issue", "publish", "personal", "validate"].includes(p.action) ||
        !isAddress(p.holderOrg) ||
        p.holderOrg.toLowerCase() === p.person.toLowerCase() ||
        /^0x0{40}$/i.test(p.holderOrg))) ||
    (p.action === "browse" &&
      (!isAddress(p.org) || p.person.toLowerCase() === p.org.toLowerCase())) ||
    p.person.toLowerCase() === WALLET_ISSUER.toLowerCase() ||
    !/^[a-zA-Z0-9-]{32,64}$/.test(p.state) ||
    (p.action === "validate" && !p.holderOrg) ||
    (["issue", "issuer-review", "validate"].includes(p.action) &&
      (typeof p.statement !== "string" ||
        !p.statement.trim() ||
        p.statement.length > 2000 ||
        !/^[A-Z][a-zA-Z0-9]{0,48}Credential$/.test(p.type) ||
        !/^\d{4}-\d\d-\d\dT/.test(p.validFrom) ||
        !Number.isFinite(Date.parse(p.validFrom)))) ||
    (p.action === "import" &&
      (!p.document?.proof ||
        !Array.isArray(p.document.type) ||
        !/^0x(?:[0-9a-f]{2})+$/i.test(p.issuerSignature))) ||
    (p.action === "publish" &&
      ((p.type !== undefined &&
        (typeof p.type !== "string" ||
          !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(p.type))) ||
        !/^0x[0-9a-f]{64}$/.test(p.hash) ||
        !/^[a-f0-9]{64}$/.test(p.ticket) ||
        !/^[a-z0-9-]{1,120}\.(me|org)$/.test(p.handle) ||
        !p.handle.endsWith(p.holderOrg ? ".org" : ".me")))
  )
    throw Error("Invalid MyOrgWallet credential request.");
  if (
    p.claims !== undefined &&
    (p.claims === null ||
      typeof p.claims !== "object" ||
      Array.isArray(p.claims) ||
      Object.keys(p.claims).length > 12 ||
      Object.entries(p.claims).some(
        ([k, v]) =>
          !/^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(k) ||
          ["constructor", "prototype", "toString"].includes(k) ||
          typeof v !== "string" ||
          v.length > 300,
      ))
  )
    throw Error("Invalid credential fields.");
  if (p.action === "validate") {
    // The validator is the signed-in person; the claims must name them and the registration they checked.
    const problem =
      p.type !== validatedRegistrationType
        ? "A validation asks for a validated registration."
        : validationDraftProblem(
            { type: p.type, statement: p.statement, validFrom: p.validFrom, claims: p.claims ?? {} },
            p.person,
          );
    if (problem) throw Error(problem);
  }
  // Display and sign the same action-specific fields. A draft cannot override its review with an attached document.
  const drafting = ["issue", "issuer-review", "validate"].includes(p.action);
  return {
    state: p.state,
    person: p.person,
    ...(p.holderOrg && { holderOrg: p.holderOrg.toLowerCase() as Address }),
    action: p.action,
    ...(p.action === "signin" && p.auto === true && { auto: true }),
    ...(["linkedin", "google", "email"].includes(p.action) &&
      ["ready", "cancelled", "failed"].includes(p.outcome) && {
        outcome: p.outcome,
      }),
    statement: drafting ? p.statement : "",
    type: drafting ? p.type : "",
    validFrom: drafting ? p.validFrom : "",
    ...(drafting && p.claims && { claims: p.claims }),
    ...(p.action === "import" && {
      document: p.document,
      issuerSignature: p.issuerSignature,
    }),
    ...(p.action === "publish" && {
      hash: p.hash,
      ...(p.type && { publicationType: p.type }),
      ticket: p.ticket,
      handle: p.handle,
    }),
    org: p.action === "browse" ? p.org : WALLET_ISSUER,
    issuer: "organization",
  };
}
async function deliverTo(token: string, org: Address, body: object) {
  const r = await fetch("/connect/credential-delivery", {
    method: "POST",
    cache: "no-store",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ org, ...body }),
  });
  const v = await r.json().catch(() => ({}));
  if (!r.ok || !v.ok)
    throw Error(
      v.needsEnable
        ? "This organization cannot receive a validation yet. Its steward opens FaithNet Home once to renew its storage, then you can validate."
        : v.error || "The organization could not take the validated registration.",
    );
  return v as { hash?: Hex };
}
/** Can this organization's own object keep a delivered credential? Asked before anything is signed or issued. */
export const organizationReceives = (token: string, org: Address) =>
  deliverTo(token, org, { check: true });
/** The validator approves; MyOrgWallet issues about the organization; the organization's own object verifies and keeps
 *  it. Home writes no vault here: it carries the credential to that object and reports what it answered. */
export async function issueValidatedRegistration(
  token: string,
  via: Via,
  p: WalletIntent,
): Promise<{ hash: Hex; validator: Address }> {
  if (p.action !== "validate" || !p.holderOrg)
    throw Error("Open a validation request.");
  const validator = p.person.toLowerCase() as Address;
  const draft = {
    type: p.type,
    statement: p.statement,
    validFrom: p.validFrom,
    claims: p.claims ?? {},
  };
  await organizationReceives(token, p.holderOrg);
  const bundle = await requestWorkspaceValidation(
    validator,
    p.holderOrg,
    draft,
    await signHashFor(via, p.person, { token }),
  );
  const hash = workspaceHash(bundle.sdJwt);
  const kept = await deliverTo(token, p.holderOrg, bundle);
  if (kept.hash !== hash)
    throw Error("The organization kept a different credential than the one issued.");
  return { hash, validator };
}
function parties(p: Pick<WalletIntent, "issuer" | "org" | "person">) {
  return p.issuer === "personal"
    ? { issuer: p.person, subject: p.org }
    : { issuer: p.org, subject: p.person };
}
const rpc = () =>
  createPublicClient({ chain: CHAIN, transport: http("/a2a/rpc") });
async function legacyOrganizationArtifacts(token: string, org: Address) {
  const r = await fetch(
    "/connect/library?" + new URLSearchParams({ org, folder }),
    { cache: "no-store", headers: { authorization: "Bearer " + token } },
  );
  const v = await r.json();
  if (!r.ok || v.error)
    throw Error(
      v.error || "Home could not read the earlier organization vault.",
    );
  if (v.owner?.toLowerCase() !== org.toLowerCase() || v.ownerKind !== "org")
    throw Error("The vault belongs to a different organization.");
  const records: WalletArtifact[] = v.artifacts.filter(
    (a: WalletArtifact) =>
      a.folder === folder &&
      /^[a-f0-9]{64}$/.test(a.id) &&
      a.name === "0x" + a.id + ".json",
  );
  return records;
}
type WalletArtifact = {
  folder: string;
  name: string;
  id: string;
  accessPolicy: string;
  bytesB64?: string;
};
async function verifiedDocument(
  vc: VerifiableCredential,
  p: Pick<WalletIntent, "issuer" | "org" | "person">,
  hash: Hex,
) {
  const { issuer, subject } = parties(p);
  if (
    credentialHash(vc) !== hash ||
    vc.issuer.toLowerCase() !== "eip155:34348:" + issuer.toLowerCase() ||
    String(vc.credentialSubject.id).toLowerCase() !==
      "did:pkh:eip155:34348:" + subject.toLowerCase() ||
    !(
      await verifyCredential(vc, classifiedSignatureVerifier(rpc()), {
        chainId: CHAIN_ID,
      })
    ).valid
  )
    throw Error("The stored credential failed FaithNet verification.");
  return vc;
}
export async function listWalletCredentials(token: string, p: WalletIntent) {
  const artifacts: WalletArtifact[] = await legacyOrganizationArtifacts(
    token,
    p.org,
  );
  const rows = [];
  for (const a of artifacts) {
    if (a.accessPolicy !== "private") continue;
    const vc: VerifiableCredential = decodeArtifact(a);
    const issuer = (["personal", "organization"] as const).find((role) => {
      const pair = parties({ ...p, issuer: role });
      return (
        vc.issuer?.toLowerCase() ===
          "eip155:34348:" + pair.issuer.toLowerCase() &&
        String(vc.credentialSubject?.id).toLowerCase() ===
          "did:pkh:eip155:34348:" + pair.subject.toLowerCase()
      );
    });
    if (!issuer) continue;
    const hash = ("0x" + a.id) as Hex;
    await verifiedDocument(vc, { ...p, issuer }, hash);
    rows.push({
      hash,
      issuer,
      type: vc.type.at(-1),
      statement: String(vc.credentialSubject.statement || ""),
      claims: vc.credentialSubject.claims as Record<string, string> | undefined,
    });
  }
  return rows;
}
export function walletCredentialType(type: unknown): string {
  return typeof type === "string" && /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(type)
    ? type
    : "VerifiableCredential";
}
export async function organizationDeliveryEnabled(
  org: Address,
): Promise<boolean> {
  const response = await fetch(
    "/a2a/interactions/" + org.toLowerCase() + "/status",
    { cache: "no-store" },
  );
  const state = await response.json().catch(() => null);
  if (
    !response.ok ||
    state?.ok !== true ||
    typeof state.deliveryGranted !== "boolean"
  ) {
    throw Error("Home could not check the organization's vault authorization.");
  }
  return state.deliveryGranted;
}

async function holderCatalog(
  token: string,
  person: Address,
  requireVault = true,
  org?: Address,
): Promise<WalletArtifact[]> {
  const response = await fetch(
    "/connect/library?" +
      new URLSearchParams({ folder: "MyOrgWallet", ...(org && { org }) }),
    {
      cache: "no-store",
      headers: { authorization: "Bearer " + token },
    },
  );
  const catalog = await response.json();
  if (
    !response.ok ||
    catalog.ownerKind !== (org ? "org" : "person") ||
    catalog.owner?.toLowerCase() !== (org ?? person).toLowerCase() ||
    !Array.isArray(catalog.artifacts)
  )
    throw Error(
      org
        ? catalog.error ||
            "Home could not verify access to the organization vault."
        : "Sign in to the individual who owns this personal vault.",
    );
  if (!org && requireVault && catalog.source !== "vault")
    throw Error(
      catalog.canSync === true && catalog.artifacts.length > 0
        ? "Open Library and choose Move to my vault to sync your saved items."
        : "Home could not confirm the Library catalog. Check vault access in Records, then reload Credentials.",
    );
  return catalog.artifacts;
}
const personalParties = (person: Address) => ({
  person,
  org: WALLET_ISSUER,
  issuer: "organization" as const,
});
function association(vc: VerifiableCredential, person: Address) {
  return {
    issuer: WALLET_ISSUER,
    subject: person,
    credentialType: CREDENTIAL_TYPE.Evidence,
    schemaId: keccak256(toBytes("myorgwallet/" + vc.type.at(-1))),
    credentialHash: credentialHash(vc),
    offchainCredentialStatusList: zeroHash,
  };
}
function associationDigest(vc: VerifiableCredential, person: Address) {
  return associationAttestationDigest({
    ...association(vc, person),
    chainId: BigInt(CHAIN_ID),
    verifyingContract: CONTRACTS.attestationRegistry,
  });
}
export type IssuedPackage = {
  document: VerifiableCredential;
  issuerSignature: Hex;
};
async function verifyPackage(
  bundle: IssuedPackage,
  person: Address,
  hash = credentialHash(bundle.document),
) {
  await verifiedDocument(bundle.document, personalParties(person), hash);
  if (
    !(await classifiedSignatureVerifier(rpc()).verifyHash({
      address: WALLET_ISSUER,
      hash: associationDigest(bundle.document, person),
      signature: bundle.issuerSignature,
    }))
  )
    throw Error("The issuer authorization for this credential is invalid.");
  return bundle;
}
function signatureId(hash: Hex) {
  return keccak256(toBytes("myorgwallet/association/" + hash)).slice(2);
}
function decodeArtifact(a?: WalletArtifact) {
  if (!a || a.accessPolicy !== "private" || !a.bytesB64)
    throw Error(
      "A required private credential or issuer authorization was not found in the vault.",
    );
  return JSON.parse(
    new TextDecoder().decode(
      Uint8Array.from(atob(a.bytesB64), (c) => c.charCodeAt(0)),
    ),
  );
}
function packageFromCatalog(
  catalog: WalletArtifact[],
  hash: Hex,
): IssuedPackage {
  const find = (dir: string, id: string) =>
    catalog.find(
      (a) => a.folder === dir && a.id === id && a.name === hash + ".json",
    );
  return {
    document: decodeArtifact(find(folder, hash.slice(2))),
    issuerSignature: decodeArtifact(
      find(authorizationFolder, signatureId(hash)),
    ).issuerSignature,
  };
}
async function workspacePackage(
  catalog: WalletArtifact[],
  person: Address,
  hash: Hex,
) {
  const row = catalog.find(
    (a) =>
      a.folder === folder &&
      a.id === hash.slice(2) &&
      a.name === hash + ".json",
  );
  if (!row) return null;
  const stored = decodeArtifact(row);
  if (
    stored?.type !== "EnvelopedVerifiableCredential" ||
    typeof stored.id !== "string" ||
    !stored.id.startsWith(envelopePrefix)
  )
    return null;
  const receipt = decodeArtifact(
    catalog.find(
      (a) =>
        a.folder === deliveryFolder &&
        a.id === deliveryId(hash) &&
        a.name === hash + ".json",
    ),
  );
  const bundle: WorkspaceCredential = {
    binding: receipt.binding,
    delivery: receipt.delivery,
    salt: receipt.salt,
    sdJwt: stored.id.slice(envelopePrefix.length),
  };
  const d = await verifyWorkspaceCredential(bundle, person, hash, rpc());
  const document: VerifiableCredential = {
    "@context": [VC_CONTEXT_V2],
    type: ["VerifiableCredential", d.type],
    issuer: "eip155:34348:" + WALLET_ISSUER.toLowerCase(),
    validFrom: d.validFrom,
    credentialSubject: {
      id: "did:pkh:eip155:34348:" + person.toLowerCase(),
      statement: d.statement,
      claims: d.claims,
    },
  };
  return { document, workspaceCredential: bundle as WorkspaceCredential };
}
export async function readHolderPackage(
  token: string,
  person: Address,
  hash: Hex,
  org?: Address,
) {
  const catalog = await holderCatalog(token, person, true, org);
  const holder = org ?? person;
  return (
    (await workspacePackage(catalog, holder, hash)) ??
    verifyPackage(packageFromCatalog(catalog, hash), holder, hash)
  );
}
export async function listHolderCredentialReferences(
  token: string,
  person: Address,
  org?: Address,
) {
  const holder = org ?? person;
  const catalog = await holderCatalog(token, person, true, org);
  const refs = [];
  for (const a of catalog) {
    if (
      a.folder !== folder ||
      a.accessPolicy !== "private" ||
      !/^[0-9a-f]{64}$/.test(a.id) ||
      a.name !== "0x" + a.id + ".json"
    )
      continue;
    const hash = ("0x" + a.id) as Hex;
    const vc = decodeArtifact(a);
    if (vc?.type === "EnvelopedVerifiableCredential") {
      const result = await workspacePackage(catalog, holder, hash);
      if (result)
        refs.push({
          hash,
          type: result.document.type.at(-1)!,
          ...(result.document.type.at(-1) === "SocialAccountCredential" &&
            ["LinkedIn", "Google"].includes(
              String((result.document.credentialSubject.claims as Record<string, unknown> | undefined)?.platform),
            ) && {
              platform: (result.document.credentialSubject.claims as Record<string, string>).platform as
                | "LinkedIn"
                | "Google",
            }),
          issuer: "myorgwallet" as const,
        });
      continue;
    }
    if (
      vc.issuer?.toLowerCase() !==
        "eip155:34348:" + WALLET_ISSUER.toLowerCase() ||
      String(vc.credentialSubject?.id).toLowerCase() !==
        "did:pkh:eip155:34348:" + holder.toLowerCase()
    )
      continue;
    await verifyPackage(packageFromCatalog(catalog, hash), holder, hash);
    refs.push({
      hash,
      type: walletCredentialType(vc.type.at(-1)),
      issuer: "myorgwallet" as const,
    });
  }
  return refs;
}
export async function signWalletPackage(
  token: string,
  via: Via,
  p: WalletIntent,
): Promise<IssuedPackage> {
  const signDigest = await signHashFor(via, WALLET_ISSUER, { token });
  const document = await signCredential(
    {
      "@context": [VC_CONTEXT_V2],
      type: ["VerifiableCredential", p.type],
      issuer: "eip155:34348:" + WALLET_ISSUER.toLowerCase(),
      validFrom: p.validFrom,
      credentialSubject: {
        id: "did:pkh:eip155:34348:" + p.person.toLowerCase(),
        statement: p.statement,
        ...(p.claims && { claims: p.claims }),
      },
    },
    {
      issuerAddress: WALLET_ISSUER,
      verifyingContract: WALLET_ISSUER,
      chainId: CHAIN_ID,
      signDigest,
    },
  );
  return verifyPackage(
    {
      document,
      issuerSignature: await signDigest(associationDigest(document, p.person)),
    },
    p.person,
  );
}
function artifact(
  hash: Hex,
  dir: string,
  id: string,
  contentType: string,
  data: unknown,
) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  return {
    id,
    folder: dir,
    name: hash + ".json",
    source: "blob",
    kind: "json-ld",
    contentType,
    accessPolicy: "private",
    bytesB64: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")),
  };
}
export async function issueWalletCredential(
  token: string,
  via: Via,
  p: WalletIntent,
) {
  const holder = p.holderOrg ?? p.person;
  const catalog = await holderCatalog(token, p.person, false, p.holderOrg);
  let hash: Hex;
  let artifacts;
  if (p.action === "import") {
    const bundle = await verifyPackage(
      { document: p.document!, issuerSignature: p.issuerSignature! },
      p.person,
    );
    hash = credentialHash(bundle.document);
    artifacts = [
      artifact(
        hash,
        folder,
        hash.slice(2),
        "application/vc+ld+json",
        bundle.document,
      ),
      artifact(
        hash,
        authorizationFolder,
        signatureId(hash),
        "application/json",
        { issuerSignature: bundle.issuerSignature },
      ),
    ];
  } else {
    if (p.action !== "issue")
      throw Error("Open a credential issuance request.");
    const draft = {
      type: p.type,
      statement: p.statement,
      validFrom: p.validFrom,
      claims: p.claims ?? {},
    };
    for (const row of catalog) {
      if (
        row.folder !== folder ||
        row.accessPolicy !== "private" ||
        !/^[0-9a-f]{64}$/.test(row.id) ||
        !row.bytesB64
      )
        continue;
      const existingHash = ("0x" + row.id) as Hex;
      const raw = decodeArtifact(row);
      if (raw?.type !== "EnvelopedVerifiableCredential") continue;
      const receipt = catalog.find(
        (a) => a.id === deliveryId(existingHash) && a.folder === deliveryFolder,
      );
      if (!receipt?.bytesB64 || decodeArtifact(receipt).requestId !== p.state)
        continue;
      const verified = await readHolderPackage(
        token,
        p.person,
        existingHash,
        p.holderOrg,
      );
      if (
        "workspaceCredential" in verified &&
        canonicalize(
          await verifyWorkspaceCredential(
            verified.workspaceCredential,
            holder,
            existingHash,
            rpc(),
          ),
        ) === canonicalize(draft)
      )
        return { hash: existingHash };
    }
    const bundle = await requestWorkspaceCredential(
      holder,
      draft,
      await signHashFor(via, holder, { token }),
    );
    hash = workspaceHash(bundle.sdJwt);
    artifacts = [
      artifact(hash, folder, hash.slice(2), "application/vc+ld+json", {
        "@context": [VC_CONTEXT_V2],
        type: "EnvelopedVerifiableCredential",
        id: envelopePrefix + bundle.sdJwt,
      }),
      artifact(hash, deliveryFolder, deliveryId(hash), "application/json", {
        binding: bundle.binding,
        salt: bundle.salt,
        delivery: bundle.delivery,
        requestId: p.state,
      }),
    ];
  }
  const response = await fetch("/connect/library", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      action: "save-batch",
      ...(p.holderOrg && { org: p.holderOrg }),
      artifacts,
    }),
  });
  const saved = await response.json();
  if (
    !response.ok ||
    !saved.ok ||
    saved.count !== artifacts.length ||
    (!p.holderOrg && saved.vault !== "landed") ||
    saved.vault === "cache-only"
  )
    throw Error(
      saved.error ||
        "FaithNet could not confirm the credential in the selected vault. Sync your Home library and retry.",
    );
  await readHolderPackage(token, p.person, hash, p.holderOrg);
  return { hash };
}
export async function publishWalletAttestation(
  token: string,
  via: Via,
  p: WalletIntent,
) {
  const holder = p.holderOrg ?? p.person;
  const bundle = await readHolderPackage(token, p.person, p.hash!, p.holderOrg);
  const { document } = bundle;
  const type = walletCredentialType(document.type.at(-1));
  if (p.publicationType && p.publicationType !== type)
    throw Error("The selected type differs from the credential in the vault.");
  if (
    !p.ticket ||
    !p.handle ||
    !/^[a-z0-9-]{1,120}\.(me|org)$/.test(p.handle) ||
    !p.handle.endsWith(p.holderOrg ? ".org" : ".me")
  )
    throw Error("Open a new publication request from MyOrgWallet.");
  if (
    CHAIN_ID !== 34348 ||
    CONTRACTS.attestationRegistry.toLowerCase() !==
      publicationRegistry.toLowerCase()
  )
    throw Error("Unexpected FaithNet registry.");
  const assertion = personalAssertion({
    person: p.person,
    organization: p.holderOrg,
    hash: p.hash!,
    type: document.type.at(-1)!,
  });
  async function send(step: string, fields: object) {
    const id = crypto.randomUUID();
    const r = await fetch("/wallet-agent/" + encodeURIComponent(p.handle!), {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "a2a-version": "1.0",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "SendMessage",
        params: {
          message: {
            messageId: id,
            role: "ROLE_USER",
            parts: [
              {
                data: {
                  skill: publicationSkill,
                  step,
                  ticket: p.ticket,
                  ...fields,
                },
              },
            ],
          },
        },
      }),
    });
    const body = await r.json();
    const msg = body.result?.message,
      data = msg?.parts?.[0]?.data;
    if (
      !r.ok ||
      body.id !== id ||
      msg?.role !== "ROLE_AGENT" ||
      data?.skill !== publicationSkill ||
      data.person !== p.person.toLowerCase() ||
      (p.holderOrg && data.holder !== holder.toLowerCase())
    )
      throw Error(
        body.error?.message ||
          "The holder agent could not complete this request.",
      );
    return data;
  }
  const sign = await signHashFor(via, holder, { token });
  const consent = await sign(assertion.digest);
  let result = await send("build", {
    ...("workspaceCredential" in bundle
      ? { workspaceCredential: bundle.workspaceCredential }
      : { document }),
    consent,
  });
  if (result.status === "signature-required") {
    const op = result.userOp;
    if (
      op?.sender?.toLowerCase() !== holder.toLowerCase() ||
      op.initCode !== "0x" ||
      op.callData !== assertion.callData(consent) ||
      !/^[0-9a-f]{64}$/.test(result.operation)
    )
      throw Error("The holder agent returned a different transaction.");
    const digest = (await rpc().readContract({
      address: CONTRACTS.entryPoint,
      abi: entryPointAbi,
      functionName: "getUserOpHash",
      args: [
        {
          ...op,
          nonce: BigInt(op.nonce),
          preVerificationGas: BigInt(op.preVerificationGas),
        } as PackedUserOperation,
      ],
    })) as Hex;
    if (digest !== result.userOpHash)
      throw Error(
        "The transaction digest differs from the approved operation.",
      );
    result = await send("submit", {
      operation: result.operation,
      signature: await sign(digest),
    });
  }
  if (
    result.status !== "published" ||
    result.uid !== assertion.uid ||
    result.hash !== p.hash
  )
    throw Error("The holder agent has not confirmed this publication.");
  return { hash: p.hash!, uid: assertion.uid, type };
}
