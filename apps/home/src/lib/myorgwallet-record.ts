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

const folder = "MyOrgWallet/Credentials";
const registryAbi = parseAbi([
  "function getAttestation(bytes32 uid) view returns ((bytes32 uid, bytes32 schemaId, bytes32 credentialType, bytes32 credentialHash, bytes32 refUID, bytes32 bilateralConsentRef, bytes32 offchainCredentialStatusList, uint64 epochBucket, uint64 revocationEpochBucket, address subject, address party2, address issuer))",
  "function assertAssociation((bytes32 schemaId, bytes32 credentialType, bytes32 credentialHash, bytes32 offchainCredentialStatusList, address subject, address issuer, bytes issuerSignature, uint256 salt) req) returns (bytes32)",
  "function isValid(bytes32 uid) view returns (bool)",
]);
export type WalletIntent = {
  action: "issue" | "publish" | "browse" | "import";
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
    !["issue", "publish", "browse", "import"].includes(p.action) ||
    !isAddress(p.person) ||
    !isAddress(p.org) ||
    p.person.toLowerCase() === p.org.toLowerCase() ||
    !["personal", "organization"].includes(p.issuer) ||
    !/^[a-zA-Z0-9-]{32,64}$/.test(p.state) ||
    (p.action === "issue" &&
      (typeof p.statement !== "string" ||
        !p.statement.trim() ||
        p.statement.length > 2000 ||
        !/^[A-Z][a-zA-Z0-9]{0,48}Credential$/.test(p.type) ||
        !/^\d{4}-\d\d-\d\dT/.test(p.validFrom) ||
        !Number.isFinite(Date.parse(p.validFrom)))) ||
    (p.action === "import" &&
      (!p.document?.proof || !Array.isArray(p.document.type))) ||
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
  return p;
}
function parties(p: WalletIntent) {
  return p.issuer === "personal"
    ? { issuer: p.person, subject: p.org }
    : { issuer: p.org, subject: p.person };
}
const rpc = () =>
  createPublicClient({ chain: CHAIN, transport: http("/a2a/rpc") });
async function vault(
  token: string,
  org: Address,
  name?: string,
  artifact?: object,
) {
  const q = new URLSearchParams({ org, folder });
  if (name) q.set("name", name);
  const r = await fetch("/connect/library?" + q, {
    cache: "no-store",
    method: artifact ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    ...(artifact
      ? { body: JSON.stringify({ action: "save", org, artifact }) }
      : {}),
  });
  const v = await r.json();
  if (!r.ok || v.error || v.vault === "cache-only")
    throw Error(
      v.error || "The organization vault did not confirm this operation.",
    );
  if (artifact) {
    if (v.ok !== true)
      throw Error("The organization vault did not confirm the save.");
    return [];
  }
  if (v.owner?.toLowerCase() !== org.toLowerCase() || v.ownerKind !== "org")
    throw Error("The vault belongs to a different organization.");
  const records: WalletArtifact[] = v.artifacts.filter(
    (a: WalletArtifact) =>
      a.folder === folder &&
      /^[a-f0-9]{64}$/.test(a.id) &&
      a.name === "0x" + a.id + ".json" &&
      (!name || a.name === name),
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
function decodePrivate(a?: WalletArtifact): VerifiableCredential {
  if (!a || a.accessPolicy !== "private" || !a.bytesB64)
    throw Error(
      "The private credential was not found in this organization vault.",
    );
  const bytes = Uint8Array.from(atob(a.bytesB64), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}
async function verifiedDocument(
  vc: VerifiableCredential,
  p: WalletIntent,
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
export async function readStoredCredential(
  token: string,
  p: WalletIntent,
  hash: Hex,
) {
  const [artifact] = await vault(token, p.org, hash + ".json");
  return verifiedDocument(decodePrivate(artifact), p, hash);
}
export async function listWalletCredentials(token: string, p: WalletIntent) {
  const artifacts: WalletArtifact[] = await vault(token, p.org);
  const rows = [];
  for (const a of artifacts) {
    if (a.accessPolicy !== "private") continue;
    const vc = decodePrivate(a);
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
    });
  }
  return rows;
}
/** The relying wallet receives only references the steward approved for these accounts. */
export function walletCredentialReferences(
  rows: Awaited<ReturnType<typeof listWalletCredentials>>,
) {
  return rows.map(({ hash, issuer, type }) => ({
    hash,
    issuer,
    type: walletCredentialType(type),
  }));
}
export function walletCredentialType(type: unknown): string {
  return typeof type === "string" && /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(type)
    ? type
    : "VerifiableCredential";
}
export async function listPersonalCredentialReferences(
  token: string,
  person: Address,
) {
  const response = await fetch(
    "/connect/library?" + new URLSearchParams({ folder }),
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
    throw Error("Home could not read this individual's credential library.");
  if (catalog.source === "cache")
    throw Error("Your credential library needs a vault sync at Home.");
  const refs = [];
  for (const artifact of catalog.artifacts) {
    if (
      artifact.isFolder ||
      artifact.source !== "blob" ||
      (artifact.folder !== folder &&
        artifact.contentType !== "application/vc+ld+json" &&
        artifact.contentType !== "application/vc+json")
    )
      continue;
    if (!artifact.bytesB64)
      throw Error("Home could not read a credential in your personal library.");
    const vc: VerifiableCredential = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(artifact.bytesB64), (c) => c.charCodeAt(0)),
      ),
    );
    if (!Array.isArray(vc.type) || !vc.type.includes("VerifiableCredential"))
      continue;
    const issuer = String(vc.issuer).toLowerCase(),
      subject = String(vc.credentialSubject?.id).toLowerCase();
    const addr = person.toLowerCase(),
      caip = "eip155:34348:" + addr;
    if (issuer !== caip && subject !== "did:pkh:" + caip && subject !== caip)
      continue;
    if (
      !(
        await verifyCredential(vc, classifiedSignatureVerifier(rpc()), {
          chainId: CHAIN_ID,
        })
      ).valid
    )
      throw Error("A personal credential failed signature verification.");
    refs.push({
      hash: credentialHash(vc),
      type: walletCredentialType(vc.type.at(-1)),
    });
  }
  return refs;
}

export async function issueWalletCredential(
  token: string,
  via: Via,
  p: WalletIntent,
) {
  const { issuer, subject } = parties(p);
  const vc =
    p.action === "import" && p.document
      ? p.document
      : await signCredential(
          {
            "@context": [VC_CONTEXT_V2],
            type: ["VerifiableCredential", p.type],
            issuer: "eip155:34348:" + issuer.toLowerCase(),
            validFrom: p.validFrom,
            credentialSubject: {
              id: "did:pkh:eip155:34348:" + subject.toLowerCase(),
              statement: p.statement,
              ...(p.claims ? { claims: p.claims } : {}),
            },
          },
          {
            issuerAddress: issuer,
            verifyingContract: issuer,
            chainId: CHAIN_ID,
            signDigest: await signHashFor(via, issuer, { token }),
          },
        );
  const digest = credentialHash(vc);
  await verifiedDocument(vc, p, digest);
  const name = digest + ".json";
  const [existing] = await vault(token, p.org, name);
  if (!existing) {
    const bytes = new TextEncoder().encode(JSON.stringify(vc));
    await vault(token, p.org, name, {
      id: digest.slice(2),
      kind: "json-ld",
      source: "blob",
      folder,
      name,
      contentType: "application/vc+ld+json",
      bytesB64: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")),
      accessPolicy: "private",
    });
  }
  await readStoredCredential(token, p, digest);
  return { hash: digest };
}
export async function publishWalletAttestation(
  token: string,
  via: Via,
  p: WalletIntent,
) {
  const vc = await readStoredCredential(token, p, p.hash!);
  const { issuer, subject } = parties(p);
  const hash = credentialHash(vc);
  const credentialType = CREDENTIAL_TYPE.Evidence;
  const schemaId = keccak256(
    toBytes("myorgwallet/" + vc.type[vc.type.length - 1]),
  );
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
  const fields = {
    issuer,
    subject,
    credentialType,
    schemaId,
    credentialHash: hash,
    offchainCredentialStatusList: zeroHash,
  };
  const digest = associationAttestationDigest({
    ...fields,
    chainId: BigInt(CHAIN_ID),
    verifyingContract: registry,
  });
  const issuerSignature = await (
    await signHashFor(via, issuer, { token })
  )(digest);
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
