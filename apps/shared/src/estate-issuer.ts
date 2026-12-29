// AN ESTATE'S ISSUER, AS EVERY PART OF THE PRODUCT MUST AGREE ON IT (spec 461 §8.2 "Estate to issuers").
//
// The build's `issuer` step makes it, the runtime serves its DID document and status lists, and the Home answers for
// it at its own host. Three consumers, one definition: the facet key ids, the facet document, the anchor's fields and
// UID, the status list addresses, and the one chain check that says a facet is live. None of it is per estate code —
// every value is a function of the estate id, the issuer agent and the chain.
//
//   facet     spec 304 `IssuerKeyFacetV1`, one per suite (INV-304-3): `es256-vc-jose` (vc+jwt, §2.1) and
//             `es256-sd-jwt` (SD-JWT VC). Signed by the issuer Smart Agent (ERC-1271), anchored by it on the
//             AttestationRegistry (REG-8: the subject sends its own association) — the ap-federation issuer
//             ceremony's fields exactly (`issuer-key-facet`, `ap.issuer-key-facet.v1`, no status list on a facet).
//   anchor    salt = the facet digest, so the UID is a pure function of the facet: a re-run recomputes it and reads
//             the chain, and nothing has to be remembered to be idempotent (the MyOrgWallet facet's rule).
//   status    `https://<home>/status/<facetKeyId>/<purpose>/<n>` (§3.3): two Bitstring lists for the vc+jwt facet
//             (`revocation`, `suspension`), one Token Status List for the SD-JWT facet (`token`).
//
// Nothing private is here: a facet carries public JWK members only, and no person appears anywhere (ADR-0040, I10).

import { associationAttestationDigest, computeAttestationUid, verifyAnchoredCredential, type AttestationReadClient } from '@agenticprimitives/attestations';
import { computeFacetHash, issuerKeyFacetValidAt, verifyIssuerKeyBinding, type IssuerKeyFacetV1, type SignedIssuerKeyFacetV1 } from '@agenticprimitives/privacy-credentials';
import { keccak256, toBytes, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { estateIssuerCredentialTypes, ESTATE_ISSUER_SUITES, estateIssuerKeyId, type EstateIssuerSuite } from './estate-issuer-names';

export * from './estate-issuer-names';

/** The anchor's typed fields — the issuer ceremony's (ap-federation `publish-issuer-facet.mts`). */
export const ISSUER_FACET_CREDENTIAL_TYPE = keccak256(toBytes('issuer-key-facet'));
export const ISSUER_FACET_SCHEMA_ID = keccak256(toBytes('ap.issuer-key-facet.v1'));
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** The facet document — public members only. `validFrom` is the build's, kept with the facet so a re-run rebuilds
 *  the SAME document (and so the same digest, the same anchor). */
export function estateIssuerFacet(input: { homeOrigin: string; agent: string; estate: string; suite: EstateIssuerSuite; publicKeyJwk: { kty: string; crv: string; x: string; y: string }; validFrom: string }): IssuerKeyFacetV1 {
  if (!ADDRESS_RE.test(input.agent)) throw new Error('the issuer is an address');
  const { kty, crv, x, y } = input.publicKeyJwk;
  if (kty !== 'EC' || crv !== 'P-256' || !/^[A-Za-z0-9_-]{43}$/.test(x) || !/^[A-Za-z0-9_-]{43}$/.test(y)) throw new Error('an issuing key is a P-256 public JWK');
  if (!Number.isFinite(Date.parse(input.validFrom))) throw new Error('validFrom is a date');
  return {
    type: 'IssuerKeyFacetV1',
    subjectAgent: input.agent.toLowerCase() as Hex,
    keyId: estateIssuerKeyId(input.estate, input.suite),
    // The pinned type names the suites 304 shipped; `es256-vc-jose` is spec 461 W1's addition to the same enum.
    suite: input.suite as IssuerKeyFacetV1['suite'],
    publicKeyJwk: { kty, crv, x, y },
    credentialTypes: [...estateIssuerCredentialTypes(input.homeOrigin)[input.suite]],
    validFrom: input.validFrom,
  };
}

/** `sha256:<hex>` → the bytes32 the Smart Agent signs and the anchor carries. */
export const facetDigestOf = (facetHash: string): Hex => {
  if (!/^sha256:[0-9a-f]{64}$/.test(facetHash)) throw new Error('a facet hash is sha256:<64 hex>');
  return `0x${facetHash.slice(7)}` as Hex;
};

/** The facet's anchor: the association the issuer signs and sends, and its UID. Pure. */
export function facetAnchor(input: { agent: Address; facetDigest: Hex; chainId: number; attestationRegistry: Address }) {
  const agent = input.agent.toLowerCase() as Address;
  const fields = {
    issuer: agent, subject: agent, credentialType: ISSUER_FACET_CREDENTIAL_TYPE, schemaId: ISSUER_FACET_SCHEMA_ID,
    credentialHash: input.facetDigest, offchainCredentialStatusList: zeroHash,
  };
  const salt = BigInt(input.facetDigest);
  return {
    fields, salt,
    uid: computeAttestationUid({ ...fields, salt, refUID: zeroHash, party2: zeroAddress }) as Hex,
    digest: associationAttestationDigest({ ...fields, chainId: BigInt(input.chainId), verifyingContract: input.attestationRegistry }) as Hex,
  };
}

/** The `assertAssociation` entry point, as the ceremony calls it (sent BY the subject, REG-8). */
export const ATTESTATION_ASSERT_ABI = [
  { type: 'function', name: 'assertAssociation', stateMutability: 'nonpayable', inputs: [{ name: 'req', type: 'tuple', components: [
    { name: 'schemaId', type: 'bytes32' }, { name: 'credentialType', type: 'bytes32' }, { name: 'credentialHash', type: 'bytes32' }, { name: 'offchainCredentialStatusList', type: 'bytes32' },
    { name: 'subject', type: 'address' }, { name: 'issuer', type: 'address' }, { name: 'issuerSignature', type: 'bytes' }, { name: 'salt', type: 'uint256' }] }], outputs: [{ type: 'bytes32' }] },
] as const;

/** One published facet: the SA-signed document and the anchor's UID. What the build hands the runtime (public). */
export interface EstateIssuerFacetEntry {
  suite: EstateIssuerSuite;
  /** The key service key that holds the facet's private half (never the key itself). */
  akcsKeyId: string;
  document: SignedIssuerKeyFacetV1;
  attestation: Hex;
}

/** The issuer as the runtime is told it (the `ISSUER` var, derived from the estate's declaration). Public. */
export interface EstateIssuerV1 {
  type: 'ap.estate-issuer.v1';
  statusMode: 'bootstrap' | 'vault';
  agent: Address;
  chainId: number;
  attestationRegistry: Address;
  facets: EstateIssuerFacetEntry[];
}

/** Parse the runtime's `ISSUER` var; null when the estate has no issuer yet. Throws on a malformed one — an estate
 *  that names an issuer it cannot describe is a broken build, not "no issuer". */
export function parseEstateIssuer(raw: string | undefined): EstateIssuerV1 | null {
  if (!raw || !raw.trim()) return null;
  const v = JSON.parse(raw) as EstateIssuerV1;
  if (v?.type !== 'ap.estate-issuer.v1' || !['bootstrap','vault'].includes(v.statusMode) || !ADDRESS_RE.test(String(v.agent)) || !ADDRESS_RE.test(String(v.attestationRegistry)) || !Number.isSafeInteger(v.chainId) || !Array.isArray(v.facets)) {
    throw new Error('ISSUER is not an ap.estate-issuer.v1 document');
  }
  for (const f of v.facets) {
    if (!(ESTATE_ISSUER_SUITES as readonly string[]).includes(f.suite) || typeof f.akcsKeyId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(String(f.attestation))) throw new Error('ISSUER names a malformed facet');
    if (f.document?.facet?.subjectAgent?.toLowerCase() !== v.agent.toLowerCase() || f.document.facet.suite !== f.suite) throw new Error('ISSUER names a facet of another agent or suite');
  }
  return v;
}

// ── the chain check (304 §verification, ATT-2) ──────────────────────────────────────────────────────────────────

/** A verifier of `isValidSignature` for a Smart Agent — `classifiedSignatureVerifier(client)` (./classified-signature). */
export interface HashVerifier { verifyHash(args: { address: Address; hash: Hex; signature: Hex }): Promise<boolean> }

export type FacetLiveness = { keyId: string; live: true; facet: IssuerKeyFacetV1 } | { keyId: string; live: false; reason: string };

/**
 * Is each published facet live ON CHAIN now? Recompute its hash, check the issuer's ERC-1271 signature over it, and
 * read its anchor: the row exists, names this content, and its content is not revoked (ATT-2, `readContract` only).
 * Then its validity window. Fail-closed: a read that fails is `live: false` with the reason, never live.
 */
export async function facetLiveness(issuer: EstateIssuerV1, deps: { client: AttestationReadClient; signatures: HashVerifier; nowMs: number }): Promise<FacetLiveness[]> {
  // Each facet is judged by itself and in its own place, so they are read together.
  return Promise.all(issuer.facets.map(async (f): Promise<FacetLiveness> => {
    const keyId = f.document.facet.keyId;
    try {
      const digest = facetDigestOf(await computeFacetHash(f.document.facet));
      const anchor = facetAnchor({ agent: issuer.agent, facetDigest: digest, chainId: issuer.chainId, attestationRegistry: issuer.attestationRegistry });
      if (anchor.uid.toLowerCase() !== f.attestation.toLowerCase()) return { keyId, live: false, reason: 'the anchor UID is not the facet\'s' };
      const bound = await verifyIssuerKeyBinding(f.document, {
        verifySaSignature: ({ signer, facetHash, signature }) => deps.signatures.verifyHash({ address: signer as Address, hash: facetDigestOf(facetHash), signature }),
        checkAttestation: async () => {
          const r = await verifyAnchoredCredential(deps.client, { registry: issuer.attestationRegistry, uid: anchor.uid as `0x${string}`, expected: { issuer: issuer.agent, subject: issuer.agent, credentialHash: digest as `0x${string}`, credentialType: ISSUER_FACET_CREDENTIAL_TYPE as `0x${string}`, schemaId: ISSUER_FACET_SCHEMA_ID as `0x${string}` } });
          return r.ok;
        },
      });
      if (!bound.ok) return { keyId, live: false, reason: bound.reason };
      if (!issuerKeyFacetValidAt(bound.facet, Math.floor(deps.nowMs / 1000))) return { keyId, live: false, reason: 'issuer_key_not_valid' };
      return { keyId, live: true, facet: bound.facet };
    } catch (e) {
      return { keyId, live: false, reason: `unreadable: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}` };
    }
  }));
}

/**
 * The chain view a DID document is generated from (registry-kit `IssuerDidChainView`, spec 461 §5): the LIVE facets
 * only, the issuer's CAIP-10 account on its chain, and its status base URL on the Home. The runtime serves the document
 * built from this, and the build's check rebuilds the same view from its own chain reads and verifies the served
 * document against it — one definition, so the two cannot drift. Pure. Accreditations join it with the `accredit`
 * step (spec 461 W2); the federation name with 459's naming.
 */
export function issuerDidChainView(issuer: EstateIssuerV1, live: readonly FacetLiveness[], homeOrigin: string) {
  const liveIds = new Set(live.filter((l) => l.live).map((l) => l.keyId));
  return {
    facets: issuer.facets
      .map((f) => f.document.facet)
      .filter((f) => liveIds.has(f.keyId))
      .map((f) => ({ subjectAgent: f.subjectAgent as `0x${string}`, keyId: f.keyId, suite: f.suite as string, ...(f.publicKeyJwk ? { publicKeyJwk: f.publicKeyJwk } : {}) })),
    accounts: [`eip155:${issuer.chainId}:${issuer.agent.toLowerCase()}`],
    statusBaseUrl: `${new URL(homeOrigin).origin}/status`,
  };
}

/** The Home host a DID names (`did:web:<host>:a:<address>`), from the Home's origin. A port is kept for local stacks. */
export const issuerDidHost = (homeOrigin: string): string => new URL(homeOrigin).host;
