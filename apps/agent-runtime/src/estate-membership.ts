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
import {
  buildOpenBadge, credentialDigestOf, credentialProfileDigests, matchesOpenBadge, parseIssuerDidWeb, VC_JWT_TYP, verifyVcJwt,
  type CredentialTypeDefinitionV1, type CredentialTypePolicyV1, type VcJwtFacetResolver,
} from '@agenticprimitives/verifiable-credentials';

import { ESTATE_MEMBERSHIP_TYPE, type MembershipStanding, type MembershipView } from '@ap-home/shared/estate-membership';
export { ESTATE_MEMBERSHIP_RECORD, ESTATE_MEMBERSHIP_TYPE, type MembershipStanding, type MembershipView } from '@ap-home/shared/estate-membership';

type Hex32 = `0x${string}`;

/** How long one credential states membership before the estate must issue it again. */
export const ESTATE_MEMBERSHIP_LIFETIME_SECONDS = 365 * 24 * 60 * 60;

const origin = (value: string) => {
  const url = new URL(value);
  if (value !== url.origin || url.protocol !== 'https:' || url.port || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname))
    throw new TypeError('An estate membership profile needs the Home’s own https origin');
  return value;
};

/**
 * The public resources of the type, for one Home: the subject's JSON Schema, the definition, the policy and their
 * digests. Pure, and a function of the origin only, so the issuer, the holder and an outside verifier each derive the
 * same digests and compare them with the ones pinned in the credential.
 */
export function estateMembershipProfile(homeOrigin: string) {
  const base = origin(homeOrigin) + '/credentials/EstateMembership/1';
  const schema = {
    $id: base + '/subject.json', $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
    properties: {
      id: { type: 'string' }, type: { const: ['AchievementSubject'] },
      achievement: { type: 'object', properties: { id: { const: ESTATE_MEMBERSHIP_TYPE } }, required: ['id'] },
    },
    required: ['id', 'type', 'achievement'], additionalProperties: false,
  };
  const definition: CredentialTypeDefinitionV1 = {
    id: ESTATE_MEMBERSHIP_TYPE, version: '1', jsonSchema: { uri: schema.$id, digest: credentialDigestOf(schema) },
    openBadge: {
      achievementType: 'Membership',
      criteria: 'The person connected to this estate’s Home with a credential that controls their own agent, and the estate accepted them as a member. The estate may suspend or revoke membership.',
    },
    issuerKinds: ['service'], disclosure: { alwaysDisclosed: ['achievement'], selectivelyDisclosable: [] },
  };
  const definitionDigest = credentialDigestOf(definition);
  const policy: CredentialTypePolicyV1 = {
    type: 'CredentialTypePolicyV1', version: '1', definitionDigest,
    subjectKinds: ['person'], issuerKinds: ['service'], assurance: 'estate-roster',
    // What the estate must have seen before it issues: a session whose credential custodies the agent on chain now.
    requiredEvidence: ['custody-session'], maxEvidenceAgeSeconds: 300, maxLifetimeSeconds: ESTATE_MEMBERSHIP_LIFETIME_SECONDS,
    statusMethods: ['BitstringStatusListEntry'], suites: [VC_JWT_TYP],
    // The holder may show it to the estate's own payment gate, and to anybody else they choose.
    requests: ['estate-sponsorship', 'peer-verification'].map((purpose) => ({
      purpose, selectors: ['achievement'], maxRetentionSeconds: 0, onwardSharing: false,
    })),
  };
  const pins = credentialProfileDigests(definition, policy);
  return { schema, definition, policy, pins };
}

/** The holder's id in the credential: their agent as a `did:pkh` account (no email, no name, nothing else). */
export const memberDid = (chainId: number, agent: string): string => {
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !/^0x[0-9a-fA-F]{40}$/.test(agent) || /^0x0{40}$/.test(agent))
    throw new TypeError('A member is an agent on a chain');
  return `did:pkh:eip155:${chainId}:${agent.toLowerCase()}`;
};

export interface MembershipBadgeInput {
  homeOrigin: string;
  /** `did:web:<home host>:a:<issuer agent>` — the estate's connect service agent. */
  issuerDid: string;
  estateName: string;
  chainId: number;
  member: string;
  /** A fresh UUID: the credential's id, `urn:uuid:<id>`. */
  id: string;
  /** Unix seconds. */
  from: number;
  /** The two entries from `bitstringStatusEntries`, at the slot the issuer reserved. */
  credentialStatus: readonly { statusPurpose: string }[];
}

/** The unsecured credential, ready for `issueVcJwt` under the issuer's facet. Refuses an issuer on another host. */
export function buildEstateMembership(input: MembershipBadgeInput) {
  const { definition, pins } = estateMembershipProfile(input.homeOrigin);
  const issuer = parseIssuerDidWeb(input.issuerDid);
  if (!issuer || issuer.host !== new URL(input.homeOrigin).hostname) throw new TypeError('The estate issues its own membership');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.id)) throw new TypeError('A credential id is a UUID');
  return buildOpenBadge({
    definition, policyDigest: pins.policyDigest, id: 'urn:uuid:' + input.id, issuerDid: input.issuerDid,
    issuerName: input.estateName, recipient: memberDid(input.chainId, input.member),
    name: `Member of ${input.estateName}`, description: `A member of the ${input.estateName} estate.`,
    from: input.from, until: input.from + ESTATE_MEMBERSHIP_LIFETIME_SECONDS, credentialStatus: input.credentialStatus,
  });
}

// ── the holder's side ───────────────────────────────────────────────────────────────────────────────────────────
export interface MembershipExpectation {
  homeOrigin: string;
  /** From the estate's own configuration (`ISSUER`), never from the credential. */
  issuerDid: string;
  chainId: number;
  member: string;
}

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
 * One path, in order, each step refusing: the issuer is the estate's pinned one → the signature and both status lists
 * (Core) → the lists are the Home's own → the credential is exactly the membership badge for THIS person under the
 * pinned definition and policy → within its lifetime → the issuer is accredited for the type.
 */
export function createMembershipVerifier(opts: MembershipVerifierOptions) {
  return async (credential: string, expected: MembershipExpectation): Promise<MembershipStanding> => {
    try {
      const { definition, pins } = estateMembershipProfile(expected.homeOrigin);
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
      if (!matchesOpenBadge(vc, definition, pins.policyDigest, memberDid(expected.chainId, expected.member))) return 'unknown';
      const { nbf, exp } = vc as { nbf: number; exp: number };
      const at = Math.floor(nowMs / 1000);
      if (exp - nbf > ESTATE_MEMBERSHIP_LIFETIME_SECONDS || nbf > at) return 'unknown';
      if (exp <= at) return 'expired';
      if (!await opts.accredited({ issuer: issuer.address, typeId: ESTATE_MEMBERSHIP_TYPE, definitionDigest: pins.definitionDigest, now: at })) return 'unknown';
      return 'valid';
    } catch {
      return 'unknown';
    }
  };
}

export interface MembershipRecordV1 {
  type: 'ap.home-estate-membership.v1';
  revision: number;
  /** The holder: `eip155:<chain>:<agent>`. */
  subject: string;
  estate: string;
  origin: string;
  held?: { format: 'vc+jwt'; credential: string; acceptedAt: number };
}

const subjectOf = (e: MembershipExpectation) => `eip155:${e.chainId}:${e.member.toLowerCase()}`;
const own = (record: MembershipRecordV1 | null, estate: string, e: MembershipExpectation) =>
  !record || (record.type === 'ap.home-estate-membership.v1' && record.subject === subjectOf(e) && record.estate === estate &&
    record.origin === e.homeOrigin && Number.isSafeInteger(record.revision) && record.revision >= 0);

/**
 * Keep a credential the estate offered: only one that verifies as valid now, for this person. Returns the next record
 * (revision + 1) for the vault's compare-and-set, or null when there is nothing to keep. A valid credential already
 * held is replaced only by a different valid one (a renewal).
 */
export async function acceptMembership(
  record: MembershipRecordV1 | null, estate: string, credential: string, expected: MembershipExpectation,
  verify: ReturnType<typeof createMembershipVerifier>, nowMs: number,
): Promise<MembershipRecordV1 | null> {
  if (!own(record, estate, expected)) throw new Error('That membership record is not this person’s on this estate');
  if (record?.held?.credential === credential) return null;
  if (await verify(credential, expected) !== 'valid') return null;
  return {
    type: 'ap.home-estate-membership.v1', revision: (record?.revision ?? -1) + 1, subject: subjectOf(expected), estate,
    origin: expected.homeOrigin, held: { format: 'vc+jwt', credential, acceptedAt: Math.floor(nowMs / 1000) },
  };
}

/** The standing of what is held, rechecked on every read (issuer, signature, both status lists, accreditation). */
export async function membershipView(
  record: MembershipRecordV1 | null, estate: string, expected: MembershipExpectation, verify: ReturnType<typeof createMembershipVerifier>,
): Promise<MembershipView> {
  if (!own(record, estate, expected)) return { held: false, standing: 'unknown' };
  if (!record?.held) return { held: false };
  const standing = await verify(record.held.credential, expected);
  if (standing === 'unknown') return { held: true, standing };
  const body = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(record.held.credential.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { validFrom: string; validUntil: string };
  return { held: true, standing, issuer: expected.issuerDid, validFrom: body.validFrom, validUntil: body.validUntil };
}

/**
 * The credential itself, for the holder to share: the compact `vc+jwt` and what a verifier needs to check it without
 * this Home's help. Given only to the holder, at their own request, and only while it verifies as valid.
 */
export async function exportMembership(
  record: MembershipRecordV1 | null, estate: string, expected: MembershipExpectation, verify: ReturnType<typeof createMembershipVerifier>,
) {
  if (!own(record, estate, expected) || !record?.held) return null;
  if (await verify(record.held.credential, expected) !== 'valid') return null;
  const { pins } = estateMembershipProfile(expected.homeOrigin);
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
