// THE ESTATE ISSUER'S CREDENTIAL TYPES, the names (Ring 0 spec 465 D1, §6.3 rule 7: "both types are rows of one
// estate issuer"). The estate's Connect agent issues every type below through one issuance path. This file is the
// part the Home, the vault and the build scripts must agree on, and it imports nothing: ids, labels, record names
// and lifetimes. The builders and the evidence checks that need the credential packages are the same rows in
// apps/agent-runtime/src/estate-credential-types.ts.
//
// Adding a type is adding a row here and its builders there. Nothing else names a type by a literal.

export const ESTATE_CREDENTIAL_TYPE_KEYS = ['member', 'email', 'name'] as const;
export type EstateCredentialTypeKey = (typeof ESTATE_CREDENTIAL_TYPE_KEYS)[number];

// A private issuer profile, never another public sign-in or sponsorship type.
export type EstateIssuanceKey = EstateCredentialTypeKey | 'reserved';
export interface EstateCredentialTypeNames {
  /** The short key: the route's `types` entry, the issuer harness's `type`, the delivery pointer's prefix. */
  readonly key: EstateCredentialTypeKey;
  /** The type definition's id: what an accreditation link, an authority facet and an issuance order name. */
  readonly typeId: string;
  /** The credential's own `type` entries after `VerifiableCredential`. */
  readonly vcTypes: readonly string[];
  /** The `credential_type` the signing evidence names: the last entry of the credential's `type`. */
  readonly signedType: string;
  /** Open Badges achievement type; null for a credential that is not a badge. */
  readonly achievementType: string | null;
  /** The issuer's rule for this type, as a standing wire's caveats name it (spec 465 §6.2.3, §6.3 rule 5). */
  readonly ruleId: string;
  /** What the issuer must have observed: the one kind of evidence the type's policy requires. */
  readonly evidenceKind: string;
  /** The assurance label in the type's policy. A verifier's policy says which labels it accepts. */
  readonly assurance: string;
  /** The holder's vault record, one per person per estate, compare-and-set on `revision`. */
  readonly holderRecord: string;
  /** The `type` field inside that record. */
  readonly holderRecordType: string;
  /** The one flag this record's own ceremony sends to the holder's object. A request names exactly one. */
  readonly holderFlag: string;
  /** How long one credential states the fact before it must be issued again. */
  readonly lifetimeSeconds: number;
  /** What this type adds to the vc+jwt facet's `credentialTypes` (the key signs nothing outside the facet's list). */
  readonly facetCredentialTypes: readonly string[];
  /** The path of the type's public resources under the Home's origin: `<home>/credentials/<resource>`. */
  readonly resource: string;
}

export const ESTATE_CREDENTIAL_TYPE_NAMES = Object.freeze({
  // Estate Member (spec 462 §3, spec 465 D11): an Open Badge, evidence is a session whose credential custodies the
  // agent on chain now. Every value here is what the code named by literals before the table existed.
  member: Object.freeze({
    key: 'member', typeId: 'urn:ap:EstateMembership', vcTypes: Object.freeze(['OpenBadgeCredential']),
    signedType: 'OpenBadgeCredential', achievementType: 'Membership',
    ruleId: 'custody-now-v1', evidenceKind: 'custody-session', assurance: 'estate-roster',
    holderRecord: 'credential.membership:home', holderRecordType: 'ap.home-estate-membership.v1', holderFlag: 'estateMembership',
    lifetimeSeconds: 365 * 24 * 60 * 60,
    facetCredentialTypes: Object.freeze(['OpenBadgeCredential', 'urn:ap:EstateMembership']),
    resource: 'EstateMembership/1',
  }),
  // Email Verified as the estate observed it (spec 465 D12, §6.3). Shaped like the federation station's Email
  // Verified (a plain credential whose subject is `{ mailboxVerified: true }`), under its own type id and its own
  // assurance label, so nothing presents one as the other (§6.3 rule 1).
  email: Object.freeze({
    key: 'email', typeId: 'urn:ap:EstateEmailVerified', vcTypes: Object.freeze(['urn:ap:EstateEmailVerified']),
    signedType: 'urn:ap:EstateEmailVerified', achievementType: null,
    ruleId: 'mailbox-challenge-v1', evidenceKind: 'mailbox-challenge',
    // `ESTATE_OBSERVED_MAILBOX_ASSURANCE` in @agenticprimitives/verifiable-credentials, in a release that is not
    // published yet. The literal stands here until that release is pinned; then import the constant.
    assurance: 'estate-observed-mailbox',
    holderRecord: 'credential.estate-email:home', holderRecordType: 'ap.home-estate-email.v1', holderFlag: 'estateEmail',
    // 30 days. The federation station's Email Verified lives 24 hours, and a copy of that here would ask a person
    // for a new code every day: this credential is issued only from a fresh mailbox challenge (spec 465 §6.3 rule 3),
    // never from a later passkey sign-in. The lifetime is part of the type's policy, so it changes the policy digest.
    lifetimeSeconds: 30 * 24 * 60 * 60,
    facetCredentialTypes: Object.freeze(['urn:ap:EstateEmailVerified']),
    resource: 'EmailVerified/1',
  }),
  // Name Registered as the estate reads it in its own chain's registry. Evidence: the registry itself, at a verified
  // final head, by every layer that signs or approves. The fact can change (a name can be transferred), so it is stated
  // for seven days at a time. Kept beside the person's other received credentials, which every grant already covers.
  name: Object.freeze({
    key: 'name', typeId: 'urn:ap:EstateNameRegistered', vcTypes: Object.freeze(['urn:ap:EstateNameRegistered']),
    signedType: 'urn:ap:EstateNameRegistered', achievementType: null,
    ruleId: 'name-owner-now-v1', evidenceKind: 'name-ownership', assurance: 'estate-registry-read',
    holderRecord: 'credential.received:estate-name', holderRecordType: 'ap.home-estate-name.v1', holderFlag: 'estateNameCredential',
    lifetimeSeconds: 7 * 24 * 60 * 60,
    facetCredentialTypes: Object.freeze(['urn:ap:EstateNameRegistered']),
    resource: 'EstateNameRegistered/1',
  }),
} as const satisfies Record<EstateCredentialTypeKey, EstateCredentialTypeNames>);

export type EstateCredentialTypeId = (typeof ESTATE_CREDENTIAL_TYPE_NAMES)[EstateCredentialTypeKey]['typeId'];

export const isEstateCredentialTypeKey = (v: unknown): v is EstateCredentialTypeKey =>
  typeof v === 'string' && Object.hasOwn(ESTATE_CREDENTIAL_TYPE_NAMES, v);

/** Every type id the estate issuer issues, in table order. */
export const ESTATE_CREDENTIAL_TYPE_IDS: readonly EstateCredentialTypeId[] = Object.freeze(ESTATE_CREDENTIAL_TYPE_KEYS.map((k) => ESTATE_CREDENTIAL_TYPE_NAMES[k].typeId));

// ── which Home issues what ──
/** A Home whose estate attests names in its own chain's registry. Public facts, one row per Home. A Home with no row
 *  issues no `name` type: its key facet, its standing approval and its pins are exactly what they were. (A town whose
 *  people are named at AP Commons has its names attested by the Commons naming issuer, not by the estate.) */
export interface EstateNameRegistry { readonly homeOrigin: string; readonly estate: string; readonly chainId: number; readonly registry: `0x${string}`; readonly root: string }
export const ESTATE_NAME_REGISTRIES: readonly EstateNameRegistry[] = Object.freeze([
  Object.freeze({ homeOrigin: 'https://www.faithnet.me', estate: 'faithnet', chainId: 34348, registry: '0x9BE6c96F198a7EDaE0Bb80c98A68EB76Cb85a4bC', root: 'me' } as const),
]);
export const estateNameRegistryAt = (homeOrigin: string | undefined): EstateNameRegistry | null =>
  ESTATE_NAME_REGISTRIES.find((r) => r.homeOrigin === homeOrigin) ?? null;
/** The rows the estate of this Home issues, in table order. */
export const estateCredentialKeysAt = (homeOrigin: string | undefined): readonly EstateCredentialTypeKey[] =>
  estateNameRegistryAt(homeOrigin) ? ESTATE_CREDENTIAL_TYPE_KEYS : ESTATE_CREDENTIAL_TYPE_KEYS.filter((k) => k !== 'name');

/** The row a type id names, or null. The id is the only thing an issuance order and an authority facet carry. */
export function estateCredentialTypeKeyOf(typeId: unknown): EstateCredentialTypeKey | null {
  return ESTATE_CREDENTIAL_TYPE_KEYS.find((k) => ESTATE_CREDENTIAL_TYPE_NAMES[k].typeId === typeId) ?? null;
}

/** The vc+jwt facet's whole `credentialTypes` list for one Home: its rows' entries, once each, in table order. A facet
 *  anchored with this list covers every type that estate issues, and nothing else. */
export const estateVcFacetCredentialTypes = (homeOrigin: string | undefined): readonly string[] =>
  [...new Set(estateCredentialKeysAt(homeOrigin).flatMap((k) => [...ESTATE_CREDENTIAL_TYPE_NAMES[k].facetCredentialTypes]))];

/** The holder-private records of the estate's own credentials, and the row each belongs to. */
export const ESTATE_CREDENTIAL_HOLDER_RECORDS: readonly string[] = Object.freeze(ESTATE_CREDENTIAL_TYPE_KEYS.map((k) => ESTATE_CREDENTIAL_TYPE_NAMES[k].holderRecord));
export function estateCredentialTypeOfRecord(record: unknown): EstateCredentialTypeKey | null {
  return ESTATE_CREDENTIAL_TYPE_KEYS.find((k) => ESTATE_CREDENTIAL_TYPE_NAMES[k].holderRecord === record) ?? null;
}
