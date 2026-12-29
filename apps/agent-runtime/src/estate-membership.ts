// ESTATE MEMBERSHIP — the credential an estate issues to a person who connected to it (spec 462 §3, "Estate or
// Organization Membership": the estate acting for its own roster).
//
// One credential, standard all the way down, so it checks anywhere, in the federation or outside it:
//   - W3C VC 2.0, an Open Badges 3.0 `OpenBadgeCredential` (Core `buildOpenBadge`), secured as `vc+jwt` (ES256);
//   - issued by the estate's connect service agent under its `es256-vc-jose` facet (`did:web:<home>:a:<agent>`);
//   - two Bitstring Status List entries (revocation, suspension) in the issuer's own lists;
//   - a type definition and a policy published by digest (461 §6), pinned in the credential itself.
// A verifier needs only public things: the issuer's DID document, its two status lists, and the two digests.
//
// THIS FILE IS THE TYPE AND THE HOLDER'S SIDE. It holds no key and signs nothing. Issuing (approval evidence, the
// status slot, the issuer's own record) is a separate step that reuses the estate issuer's publication path; until
// that exists nothing here can mint a credential, and nothing here pretends to.
//
// The holder keeps it in a record of its own (`credential.membership:home`), not in `credential.federated:home`: that
// record is for credentials an INDEPENDENT service issued, and its verifier refuses the estate's own agent as issuer
// on purpose (462 §4.1). Membership is the estate's own fact, so it is kept and checked by its own rules, here.
import { parseIssuerDidWeb, verifyVcJwt, type VcJwtFacetResolver } from '@agenticprimitives/verifiable-credentials';

import { type MembershipStanding, type MembershipView } from '@ap-home/shared/estate-membership';
import {
  ESTATE_CREDENTIAL_TYPES, memberAccount, type EstateCredentialExpectation, type EstateCredentialInput, type EstateCredentialTypeRow,
} from './estate-credential-types.js';
export { ESTATE_MEMBERSHIP_RECORD, ESTATE_MEMBERSHIP_TYPE, type MembershipStanding, type MembershipView } from '@ap-home/shared/estate-membership';
export { memberDid } from './estate-credential-types.js';

type Hex32 = `0x${string}`;
// Estate Member is one row of the estate's credential type table (./estate-credential-types.ts, Ring 0 spec 465 D1).
// The names below are that row, kept so the code that speaks of membership reads as it did.
const MEMBER = ESTATE_CREDENTIAL_TYPES.member;

/** How long one credential states membership before the estate must issue it again. */
export const ESTATE_MEMBERSHIP_LIFETIME_SECONDS = MEMBER.lifetimeSeconds;

/**
 * The public resources of the type, for one Home: the subject's JSON Schema, the definition, the policy and their
 * digests. Pure, and a function of the origin only, so the issuer, the holder and an outside verifier each derive the
 * same digests and compare them with the ones pinned in the credential.
 */
export const estateMembershipProfile = (homeOrigin: string) => MEMBER.profile(homeOrigin);

export type MembershipBadgeInput = EstateCredentialInput;

export { buildEstateMembership } from './estate-credential-types.js';

// ── the holder's side ───────────────────────────────────────────────────────────────────────────────────────────
/** `issuerDid` is from the estate's own configuration (`ISSUER`), never from the credential. */
export type MembershipExpectation = EstateCredentialExpectation;

export interface MembershipVerifierOptions {
  now(): number;                                   // ms
  /** The facet behind the `kid`: SA-signed facet document and its live attestation (spec 304). */
  resolveFacet: VcJwtFacetResolver;
  /** The compact `vc+jwt` of a status list. Only ever called for a list on the Home's own origin. */
  fetchStatusList(url: string): Promise<string>;
  /** Is this issuer accredited by the estate for this type and definition, under the pinned root, now? */
  accredited(q: { issuer: `0x${string}`; typeId: string; definitionDigest: Hex32; now: number }): Promise<boolean>;
}

/**
 * One path for every row of the estate's table, in order, each step refusing: the issuer is the estate's pinned one →
 * the signature and both status lists (Core) → the lists are the Home's own → the credential is exactly the row's
 * credential for THIS person under the pinned definition and policy → within the row's lifetime → the issuer is
 * accredited for the row's type.
 */
export function createEstateCredentialVerifier(row: EstateCredentialTypeRow, opts: MembershipVerifierOptions) {
  return async (credential: string, expected: MembershipExpectation): Promise<MembershipStanding> => {
    try {
      const { pins } = row.profile(expected.homeOrigin);
      const issuer = parseIssuerDidWeb(expected.issuerDid);
      const host = new URL(expected.homeOrigin).hostname;
      if (!issuer || issuer.host !== host || typeof credential !== 'string' || credential.length > 16_384) return 'unknown';
      const nowMs = opts.now();
      const result = await verifyVcJwt(credential, {
        expectedIssuerDid: expected.issuerDid, resolveFacet: opts.resolveFacet, nowMs,
        fetchStatusList: async (url) => {
          if (new URL(url).origin !== expected.homeOrigin) throw new Error('status list is not the estate’s own');
          return opts.fetchStatusList(url);
        },
      });
      if (!result.valid) {
        if (result.status === 'revoked' || result.status === 'suspended') return result.status;
        return result.reason === 'credential_expired' ? 'expired' : 'unknown';
      }
      const vc = result.credential;
      if (!result.statusChecked || result.issuer !== issuer.address) return 'unknown';
      if (!row.matches(vc, expected)) return 'unknown';
      const valid = row.interval(vc);
      const at = Math.floor(nowMs / 1000);
      if (!valid || valid.until - valid.from > row.lifetimeSeconds || valid.from > at) return 'unknown';
      if (valid.until <= at) return 'expired';
      if (!await opts.accredited({ issuer: issuer.address, typeId: row.typeId, definitionDigest: pins.definitionDigest, now: at })) return 'unknown';
      return 'valid';
    } catch {
      return 'unknown';
    }
  };
}
/** The member row's verifier. */
export const createMembershipVerifier = (opts: MembershipVerifierOptions) => createEstateCredentialVerifier(MEMBER, opts);

/** The holder's record of one row. `type` is the row's `holderRecordType`; the member row's is the first below. */
export interface MembershipRecordV1 {
  type: 'ap.home-estate-membership.v1' | 'ap.home-estate-email.v1' | 'ap.home-estate-name.v1';
  revision: number;
  /** The holder: `eip155:<chain>:<agent>`. */
  subject: string;
  estate: string;
  origin: string;
  held?: { format: 'vc+jwt'; credential: string; acceptedAt: number };
}

const subjectOf = (e: MembershipExpectation) => memberAccount(e.chainId, e.member);
const own = (record: MembershipRecordV1 | null, estate: string, e: MembershipExpectation, row: EstateCredentialTypeRow) =>
  !record || (record.type === row.holderRecordType && record.subject === subjectOf(e) && record.estate === estate &&
    record.origin === e.homeOrigin && Number.isSafeInteger(record.revision) && record.revision >= 0);

/**
 * Keep a credential the estate offered: only one that verifies as valid now, for this person. Returns the next record
 * (revision + 1) for the vault's compare-and-set, or null when there is nothing to keep. A valid credential already
 * held is replaced only by a different valid one (a renewal).
 */
export async function acceptMembership(
  record: MembershipRecordV1 | null, estate: string, credential: string, expected: MembershipExpectation,
  verify: ReturnType<typeof createMembershipVerifier>, nowMs: number, row: EstateCredentialTypeRow = MEMBER,
): Promise<MembershipRecordV1 | null> {
  if (!own(record, estate, expected, row)) throw new Error('That membership record is not this person’s on this estate');
  if (record?.held?.credential === credential) return null;
  if (await verify(credential, expected) !== 'valid') return null;
  return {
    type: row.holderRecordType as MembershipRecordV1['type'], revision: (record?.revision ?? -1) + 1, subject: subjectOf(expected), estate,
    origin: expected.homeOrigin, held: { format: 'vc+jwt', credential, acceptedAt: Math.floor(nowMs / 1000) },
  };
}

/** The standing of what is held, rechecked on every read (issuer, signature, both status lists, accreditation). */
export async function membershipView(
  record: MembershipRecordV1 | null, estate: string, expected: MembershipExpectation, verify: ReturnType<typeof createMembershipVerifier>,
  row: EstateCredentialTypeRow = MEMBER,
): Promise<MembershipView> {
  if (!own(record, estate, expected, row)) return { held: false, standing: 'unknown' };
  if (!record?.held) return { held: false };
  const standing = await verify(record.held.credential, expected);
  if (standing === 'unknown') return { held: true, standing };
  const body = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(record.held.credential.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { validFrom: string; validUntil: string ; credentialSubject?: { name?: string } };
  return { held: true, standing, issuer: expected.issuerDid, validFrom: body.validFrom, validUntil: body.validUntil,
    ...(row.key === 'name' && body.credentialSubject?.name ? { name: body.credentialSubject.name } : {}) };
}

/**
 * The credential itself, for the holder to share: the compact `vc+jwt` and what a verifier needs to check it without
 * this Home's help. Given only to the holder, at their own request, and only while it verifies as valid.
 */
export async function exportMembership(
  record: MembershipRecordV1 | null, estate: string, expected: MembershipExpectation, verify: ReturnType<typeof createMembershipVerifier>,
  row: EstateCredentialTypeRow = MEMBER,
) {
  if (!own(record, estate, expected, row) || !record?.held) return null;
  if (await verify(record.held.credential, expected) !== 'valid') return null;
  const { pins } = row.profile(expected.homeOrigin);
  const issuer = parseIssuerDidWeb(expected.issuerDid)!;
  return {
    format: 'vc+jwt' as const, mediaType: 'application/vc+jwt' as const, credential: record.held.credential,
    verify: {
      issuer: expected.issuerDid, didDocument: `${expected.homeOrigin}/a/${issuer.address}/did.json`,
      definition: `${expected.homeOrigin}/types/${pins.definitionDigest}.json`, policy: `${expected.homeOrigin}/types/${pins.policyDigest}.json`,
      ...pins,
    },
  };
}
