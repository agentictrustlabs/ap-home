import {
  b64u,
  canonicalize,
  computeFacetHash,
  presentSdJwt,
  type IssuerKeyFacetV1,
  type SignedIssuerKeyFacetV1,
} from "@agenticprimitives/privacy-credentials";
import {
  createPublicClient,
  encodeFunctionData,
  http,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import {
  assertFacetScope,
  deliveryAudience,
  facetAssociation,
  issuingWorkspace,
  orgIssuer,
  validationPurpose,
  verifyFreshWorkspaceCredential,
  workspaceHash,
  type WorkspaceCredential,
  type WorkspaceDraft,
} from "@ap-home/shared/myorgwallet-issuer";
import {
  publicationAbi,
  publicationRegistry,
} from "@ap-home/shared/myorgwallet-publication";
import { executeCalls, type SignHash } from "../connect-client";
import { classifiedSignatureVerifier } from "@ap-home/shared/classified-signature";
import { CHAIN } from "./chain";
const rpc = () =>
  createPublicClient({ chain: CHAIN, transport: http("/a2a/rpc") });
async function issuerRequest(path: string, body?: object) {
  const r = await fetch("/wallet-issuer/" + path, {
    method: body ? "POST" : "GET",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    headers: { "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  const value = await r.json();
  if (!r.ok || value.error)
    throw Error(
      value.error?.message ||
        value.error ||
        "The MyOrgWallet workspace could not complete the request.",
    );
  return value;
}
export async function prepareIssuerCeremony() {
  const config = await issuerRequest("configuration");
  // A stable daily start makes a retry recover the same on-chain anchor.
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const facet = {
    ...config,
    validFrom: start.toISOString(),
    validUntil: new Date(start.getTime() + 365 * 86400000).toISOString(),
  } as IssuerKeyFacetV1;
  assertFacetScope(facet);
  return facet;
}
export async function authorizeIssuer(facet: IssuerKeyFacetV1, sign: SignHash) {
  assertFacetScope(facet);
  const hash = await computeFacetHash(facet),
    digest = ("0x" + hash.slice(7)) as Hex;
  const doc = { facet, facetHash: hash, signature: await sign(digest) };
  if(!await classifiedSignatureVerifier(rpc()).verifyHash({address:orgIssuer,hash:digest,signature:doc.signature}))throw Error("The signing credential is not authorized by myorgwallet-app.org.");
  const a = facetAssociation(digest);
  if (
    !(await rpc().readContract({
      address: publicationRegistry,
      abi: publicationAbi,
      functionName: "isValid",
      args: [a.uid],
    }))
  ) {
    const data = encodeFunctionData({
      abi: publicationAbi,
      functionName: "assertAssociation",
      args: [
        { ...a.fields, salt: a.salt, issuerSignature: await sign(a.digest) },
      ],
    });
    const result = await executeCalls(orgIssuer, sign, [
      { to: publicationRegistry, data, value: 0n },
    ]);
    if (!result.ok) throw Error(result.error);
  }
  const registered = await issuerRequest("register", doc);
  if (registered.facetHash !== hash)
    throw Error("The workspace did not confirm the issuer authorization.");
  return a.uid;
}
function deviceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const q = indexedDB.open("faithnet-myorgwallet-holder", 1);
    q.onupgradeneeded = () => q.result.createObjectStore("keys");
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}
async function holderKey(person: Address) {
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const db = await deviceDb();
  try {
    return await new Promise<CryptoKeyPair>((resolve, reject) => {
      const tx = db.transaction("keys", "readwrite"),
        s = tx.objectStore("keys"),
        q = s.get(person.toLowerCase());
      let key: CryptoKeyPair;
      q.onsuccess = () => {
        key = q.result ?? generated;
        if (!q.result) s.add(key, person.toLowerCase());
      };
      tx.oncomplete = () => resolve(key);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
export function requestWorkspaceCredential(
  person: Address,
  draft: WorkspaceDraft,
  sign: SignHash,
): Promise<WorkspaceCredential> {
  return requestFromWorkspace(person, draft, sign);
}
/** A validated registration: `validator` approves with their own account (`sign`) and `organization` is the subject.
 *  The key this credential is bound to is the validator's device key, so the delivery proof is the validator's: it
 *  shows who handed the credential over. The organization is named by the subject, never by that key. */
export function requestWorkspaceValidation(
  validator: Address,
  organization: Address,
  draft: WorkspaceDraft,
  sign: SignHash,
): Promise<WorkspaceCredential> {
  return requestFromWorkspace(organization, draft, sign, validator);
}
async function requestFromWorkspace(
  person: Address,
  draft: WorkspaceDraft,
  sign: SignHash,
  validator?: Address,
): Promise<WorkspaceCredential> {
  const device = await holderKey(validator ?? person);
  const { kty, crv, x, y } = await crypto.subtle.exportKey(
    "jwk",
    device.publicKey,
  );
  const salt = ("0x" +
    Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")) as Hex;
  const approval = {
    purpose: validator ? validationPurpose : "myorgwallet.credential.issue",
    chainId: 34348,
    workspace: issuingWorkspace,
    issuer: orgIssuer,
    person: person.toLowerCase(),
    ...(validator && { validator: validator.toLowerCase() }),
    holderKey: { kty, crv, x, y },
    salt,
    expires: Math.floor(Date.now() / 1000) + 600,
    draft,
  };
  const signature = await sign(keccak256(toBytes(canonicalize(approval)))),
    id = crypto.randomUUID();
  const r = await issuerRequest("a2a", {
    jsonrpc: "2.0",
    id,
    method: "SendMessage",
    params: {
      message: {
        role: "ROLE_USER",
        messageId: id,
        parts: [{ data: { skill: approval.purpose, approval, signature } }],
      },
    },
  });
  const issued = r.result?.message?.parts?.[0]?.data as
    | { sdJwt: string; binding: SignedIssuerKeyFacetV1; salt: string }
    | undefined;
  if (
    r.id !== id ||
    r.result.message.role !== "ROLE_AGENT" ||
    !issued ||
    issued.salt !== salt ||
    typeof issued.sdJwt !== "string"
  )
    throw Error("Unexpected workspace issuance response.");
  const hash = workspaceHash(issued.sdJwt);
  const delivery = await presentSdJwt({
    sdJwt: issued.sdJwt,
    discloseClaims: ["draft", "subject"],
    audience: deliveryAudience,
    nonce: hash,
    holderSign: async (bytes) =>
      b64u(
        new Uint8Array(
          await crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            device.privateKey,
            new Uint8Array(bytes),
          ),
        ),
      ),
  });
  const bundle = { ...issued, salt, delivery };
  if (
    canonicalize(
      await verifyFreshWorkspaceCredential(bundle, person, hash, rpc()),
    ) !== canonicalize(draft)
  )
    throw Error("The issued statement differs from your approved request.");
  return bundle;
}
