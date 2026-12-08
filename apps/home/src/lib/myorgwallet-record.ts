import {
  associationAttestationDigest,
  computeAttestationUid,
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
  encodeFunctionData,
  http,
  isAddress,
  keccak256,
  parseAbi,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { CHAIN, CHAIN_ID, CONTRACTS } from "./chain";
import { classifiedSignatureVerifier } from "@ap-home/shared/classified-signature";
import { executeCalls } from "../connect-client";
import { signHashFor, type Via } from "../home/onboarding";

export const WALLET_ISSUER =
  "0xdb2f1e360F7CD39EaF8031c9f7Bd18a517d07fDB" as const;
const authorizationFolder = "MyOrgWallet/PublicationAuthorizations";
const folder = "MyOrgWallet/Credentials";
const registryAbi = parseAbi([
  "function getAttestation(bytes32 uid) view returns ((bytes32 uid, bytes32 schemaId, bytes32 credentialType, bytes32 credentialHash, bytes32 refUID, bytes32 bilateralConsentRef, bytes32 offchainCredentialStatusList, uint64 epochBucket, uint64 revocationEpochBucket, address subject, address party2, address issuer))",
  "function assertAssociation((bytes32 schemaId, bytes32 credentialType, bytes32 credentialHash, bytes32 offchainCredentialStatusList, address subject, address issuer, bytes issuerSignature, uint256 salt) req) returns (bytes32)",
  "function isValid(bytes32 uid) view returns (bool)",
]);
export type WalletIntent = {
  action:
    | "issue"
    | "publish"
    | "browse"
    | "import"
    | "issuer-review"
    | "personal";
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
      "publish",
      "browse",
      "import",
      "issuer-review",
      "personal",
    ].includes(p.action) ||
    !isAddress(p.person) ||
    (p.action === "browse" &&
      (!isAddress(p.org) || p.person.toLowerCase() === p.org.toLowerCase())) ||
    p.person.toLowerCase() === WALLET_ISSUER.toLowerCase() ||
    !/^[a-zA-Z0-9-]{32,64}$/.test(p.state) ||
    (["issue", "issuer-review"].includes(p.action) &&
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
    (p.action === "publish" && !/^0x[0-9a-f]{64}$/.test(p.hash))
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
  // Display and sign the same action-specific fields. A draft cannot override its review with an attached document.
  const drafting = p.action === "issue" || p.action === "issuer-review";
  return {
    state: p.state,
    person: p.person,
    action: p.action,
    statement: drafting ? p.statement : "",
    type: drafting ? p.type : "",
    validFrom: drafting ? p.validFrom : "",
    ...(drafting && p.claims && { claims: p.claims }),
    ...(p.action === "import" && {
      document: p.document,
      issuerSignature: p.issuerSignature,
    }),
    ...(p.action === "publish" && { hash: p.hash }),
    org: p.action === "browse" ? p.org : WALLET_ISSUER,
    issuer: "organization",
  };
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
async function personalCatalog(
  token: string,
  person: Address,
  requireVault = true,
): Promise<WalletArtifact[]> {
  const response = await fetch(
    "/connect/library?" + new URLSearchParams({ folder: "MyOrgWallet" }),
    {
      cache: "no-store",
      headers: { authorization: "Bearer " + token },
    },
  );
  const catalog = await response.json();
  if (
    !response.ok ||
    catalog.ownerKind !== "person" ||
    catalog.owner?.toLowerCase() !== person.toLowerCase() ||
    !Array.isArray(catalog.artifacts)
  )
    throw Error("Sign in to the individual who owns this personal vault.");
  if (requireVault && catalog.source !== "vault")
    throw Error(
      "Home could not confirm the personal vault. Open your Home library and sync the vault.",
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
export async function readPersonalPackage(
  token: string,
  person: Address,
  hash: Hex,
) {
  const catalog = await personalCatalog(token, person);
  return verifyPackage(packageFromCatalog(catalog, hash), person, hash);
}
export async function listPersonalCredentialReferences(
  token: string,
  person: Address,
) {
  const catalog = await personalCatalog(token, person);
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
    if (
      vc.issuer?.toLowerCase() !==
        "eip155:34348:" + WALLET_ISSUER.toLowerCase() ||
      String(vc.credentialSubject?.id).toLowerCase() !==
        "did:pkh:eip155:34348:" + person.toLowerCase()
    )
      continue;
    await verifyPackage(packageFromCatalog(catalog, hash), person, hash);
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
  await personalCatalog(token, p.person, false);
  const bundle =
    p.action === "import"
      ? await verifyPackage(
          { document: p.document!, issuerSignature: p.issuerSignature! },
          p.person,
        )
      : await signWalletPackage(token, via, p);
  const hash = credentialHash(bundle.document);
  const response = await fetch("/connect/library", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      action: "save-batch",
      artifacts: [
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
      ],
    }),
  });
  const saved = await response.json();
  if (
    !response.ok ||
    !saved.ok ||
    saved.count !== 2 ||
    saved.vault !== "landed"
  )
    throw Error(
      saved.error ||
        "FaithNet could not confirm the credential in your personal vault. Sync your Home library and retry.",
    );
  await readPersonalPackage(token, p.person, hash);
  return { hash };
}
export async function publishWalletAttestation(
  token: string,
  via: Via,
  p: WalletIntent,
) {
  const { document: vc, issuerSignature } = await readPersonalPackage(
    token,
    p.person,
    p.hash!,
  );
  const fields = association(vc, p.person);
  const {
    issuer,
    subject,
    credentialHash: hash,
    credentialType,
    schemaId,
  } = fields;
  const salt = BigInt(hash);
  const uid = computeAttestationUid({
    issuer,
    subject,
    party2: zeroAddress,
    credentialHash: hash,
    credentialType,
    salt,
    refUID: zeroHash,
  });
  const registry = CONTRACTS.attestationRegistry;
  const client = rpc();
  async function valid() {
    const read = { address: registry, abi: registryAbi, args: [uid] as const };
    if (!(await client.readContract({ ...read, functionName: "isValid" })))
      return false;
    const record = await client.readContract({
      ...read,
      functionName: "getAttestation",
    });
    if (
      record.uid !== uid ||
      record.credentialHash !== hash ||
      record.schemaId !== schemaId ||
      record.credentialType !== credentialType ||
      record.issuer.toLowerCase() !== issuer.toLowerCase() ||
      record.subject.toLowerCase() !== subject.toLowerCase() ||
      record.offchainCredentialStatusList !== zeroHash
    )
      throw Error("The registry entry does not match this credential.");
    return true;
  }
  if (await valid()) return { hash, uid };
  const data = encodeFunctionData({
    abi: registryAbi,
    functionName: "assertAssociation",
    args: [{ ...fields, salt, issuerSignature }],
  });
  const result = await executeCalls(
    subject,
    await signHashFor(via, subject, { token }),
    [{ to: registry, value: 0n, data }],
  );
  if (!result.ok) {
    if (await valid()) return { hash, uid };
    throw Error(result.error);
  }
  if (!(await valid()))
    throw Error(
      "FaithNet has not confirmed the attestation yet. Reopen the stored credential to check it.",
    );
  return { hash, uid, tx: result.txHash };
}
