// The operator and the evidence authority check the same closed estate profile.
// None of these structures are accepted on the workload-facing endpoint.
//
// One check for every credential type the estate issues. The order names a row
// of the estate's table (../estate-credential-types.ts) by its type id, and the
// row supplies what used to be literals here: the type, the assurance, the
// evidence kind, how the document is recognised, and the evidence the approval
// must carry.
import { z } from 'zod';
import { DEFAULT_SUBSET_HANDLERS, ISSUANCE_RAR_TYPE, intentDigest, issuanceTypeToken, readGrant,
  type Delegation, type EnforcerAddresses, type IssuanceStepV1 } from '@agenticprimitives/delegation';
import {
  bitstringStatusEntries, checkIssuanceProfile, credentialDigestOf, VC_JOSE_SUITE, VC_JWT_TYP,
  type CredentialTypeDefinitionV1, type CredentialTypePolicyV1, type VcJwtIssuerFacet,
} from '@agenticprimitives/verifiable-credentials';
import { personHomeAt } from '@ap-home/shared/person-access';
import { estateIssuerKeyId, statusListUrl } from '@ap-home/shared/estate-issuer-names';
import {
  ESTATE_CREDENTIAL_TYPE_IDS, estateCredentialKeysAt, estateCredentialTypeById, estateVcFacetCredentialTypes, isReceiptJws, isRegisteredName, isReservedReceipt,
  type EstateCredentialTypeId, type EstateCredentialTypeRow, type EstateEvidencePorts, type MembershipCustody,
} from '../estate-credential-types.js';
import type { EstateBadgeOrder } from './client.js';

const digest = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform(v => v as `0x${string}`);
const address = z.string().regex(/^0x(?!0{40}$)[0-9a-fA-F]{40}$/).transform(v => v.toLowerCase() as `0x${string}`);
const publicKeyJwk = z.strictObject({
  kty: z.literal('EC'), crv: z.literal('P-256'),
  x: z.string().regex(/^[\w-]{43}$/), y: z.string().regex(/^[\w-]{43}$/),
});
export const estateBadgeOrder = z.strictObject({
  kind: z.literal('estate-membership'), profile: z.literal('reserved').optional(),
  credentialType: z.string().refine((v): v is EstateCredentialTypeId => (ESTATE_CREDENTIAL_TYPE_IDS as readonly string[]).includes(v)),
  member: address, subject: address, operation: digest,
  keyId: z.string().regex(/^issuer-key:vc-jose:[a-z][a-z0-9-]{1,30}-connect-1$/),
  akcsKeyId: z.string().regex(/^[\w.:-]{1,200}$/),
}).refine(order => !!estateCredentialTypeById(order.credentialType, order.profile));
export const estateBadgePolicy = z.strictObject({
  estate: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  homeOrigin: z.url({ protocol: /^https$/ }).refine(s => new URL(s).origin === s && !new URL(s).port),
  definitionDigest: digest, policyDigest: digest, publicKeyJwk,
});
export type EstateBadgePolicy = z.output<typeof estateBadgePolicy>;

// The reserved facet is additive. Existing key, definition, estate and approver,
// with a separate, explicitly configured policy and a different standing grant.
interface PolicyPin {
  credentialType: string; akcsKeyId?: string; badge?: EstateBadgePolicy;
  standing?: { standingHash: string; approver: string };
}
export function reservedSibling(base: PolicyPin | undefined, reserved: PolicyPin) {
  if (!base?.badge || !base.standing || !reserved.badge || !reserved.standing ||
      base.credentialType !== reserved.credentialType || base.akcsKeyId !== reserved.akcsKeyId ||
      base.standing.approver !== reserved.standing.approver || base.standing.standingHash === reserved.standing.standingHash ||
      base.badge.estate !== reserved.badge.estate || base.badge.homeOrigin !== reserved.badge.homeOrigin ||
      intentDigest(base.badge.publicKeyJwk) !== intentDigest(reserved.badge.publicKeyJwk)) return false;
  try {
    const deployed = estateCredentialTypeById(base.credentialType);
    const row = estateCredentialTypeById(reserved.credentialType, 'reserved');
    if (deployed?.key !== 'member' || row?.key !== 'reserved') return false;
    const original = deployed.profile(base.badge.homeOrigin).pins, current = row.profile(reserved.badge.homeOrigin).pins;
    return original.definitionDigest === current.definitionDigest && original.policyDigest !== current.policyDigest &&
      base.badge.definitionDigest === original.definitionDigest && base.badge.policyDigest === original.policyDigest &&
      reserved.badge.definitionDigest === current.definitionDigest && reserved.badge.policyDigest === current.policyDigest;
  } catch { return false; }
}

// The approval must be narrowly scoped in the signed caveats themselves.
// Checking that a broader standing grant covers this step would allow policy drift.
export function reservedStanding(wire: Delegation, enforcers: EnforcerAddresses, step: IssuanceStepV1) {
  const grant = readGrant(wire, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS);
  const { credentialTypeDigest, policyDigest, issuerKeyId, audience, ruleId } = step;
  return grant?.limits?.types === JSON.stringify([issuanceTypeToken({ credentialTypeDigest, policyDigest })]) &&
    grant.limits.issuerKeyIds === JSON.stringify([issuerKeyId]) && grant.limits.audiences === JSON.stringify([audience]) &&
    grant.limits.ruleIds === JSON.stringify([ruleId]);
}

export interface ApprovedEstateBadge {
  /** Unsecured output of buildEstateMembership from the issuer's current reservation. */
  credential: Record<string, unknown>;
  definition: CredentialTypeDefinitionV1;
  policy: CredentialTypePolicyV1;
  /** Independently resolved live facet, projected to its public fields. */
  facet: VcJwtIssuerFacet;
  reservation: {
    operation: string;
    issuer: string;
    policyDigest: string;
    slots: readonly { list: string; index: number }[];
  };
}
/** What the approver read for one issuance. The fixed observation, plus the row's evidence as the approver found it,
 *  and the evidence itself so the next layer checks it again with its own reader: for a `custody-session` row the
 *  approver's own chain read (`custody`) and the credential it read custody of (`credential`); for a
 *  `mailbox-challenge` or `reserved-session` row, the result and receipt verified independently at each station. */
export type EstateConnection = {
  estate: string; chainId: number; member: string; operation: string;
  accepted: boolean; observedAt: number; expiresAt: number;
} & ({ custody: boolean; credential: MembershipCustody } | { mailbox: boolean; receipt: string } | { reserved: boolean; receipt: string }
  /** `receipt` is the name the registry was asked about. */
  | { registered: boolean; receipt: string });

const slot = z.strictObject({ list: z.string(), index: z.number().int().nonnegative() });
const seconds = z.number().int().positive();
const observed = { estate: z.string(), chainId: seconds, member: address, operation: digest,
  accepted: z.literal(true), observedAt: seconds, expiresAt: seconds };
// The approval's connection, per evidence kind. Closed: a connection that states another kind's evidence, or none,
// does not parse, so a type is never approved on another type's proof.
const custodyCredential = z.union([
  z.strictObject({ kind: z.literal('eoa'), address }),
  z.strictObject({ kind: z.literal('passkey'), digest }),
]);
const connections = {
  'custody-session': z.strictObject({ ...observed, custody: z.literal(true), credential: custodyCredential }),
  'reserved-session': z.strictObject({ ...observed, reserved: z.literal(true), receipt: z.string().refine(isReservedReceipt) }),
  'mailbox-challenge': z.strictObject({ ...observed, mailbox: z.literal(true), receipt: z.string().refine(isReceiptJws) }),
  'name-ownership': z.strictObject({ ...observed, registered: z.literal(true), receipt: z.string().refine(isRegisteredName) }),
};
const connectionOf = (row: EstateCredentialTypeRow) => {
  if (!Object.hasOwn(connections, row.evidenceKind)) throw Error('estate_badge_denied');
  return connections[row.evidenceKind as keyof typeof connections];
};
const badgeResponse = (row: EstateCredentialTypeRow) => z.strictObject({
  connection: connectionOf(row),
  badge: z.strictObject({
    credential: z.record(z.string(), z.unknown()),
    // Core validates the complete definition and policy before checking the pins.
    definition: z.custom<CredentialTypeDefinitionV1>(v => !!v && typeof v === 'object'),
    policy: z.custom<CredentialTypePolicyV1>(v => !!v && typeof v === 'object'),
    facet: z.strictObject({
      subjectAgent: address, keyId: z.string(), suite: z.literal(VC_JOSE_SUITE), publicKeyJwk,
      credentialTypes: z.array(z.string()),
    }),
    reservation: z.strictObject({
      operation: digest, issuer: z.string(), policyDigest: digest, slots: z.tuple([slot, slot]),
    }),
  }),
});
function requireBadge(allowed: unknown): asserts allowed {
  if (!allowed) throw Error('estate_badge_denied');
}

const rowOf = (order: EstateBadgeOrder) => {
  const row = estateCredentialTypeById(order.credentialType, order.profile);
  requireBadge(row && (row.key === 'reserved') === (order.profile === 'reserved'));
  return row as EstateCredentialTypeRow;
};

export function checkEstateBadge(order: EstateBadgeOrder, chainId: number, pins: EstateBadgePolicy,
  approval: unknown, now: number) {
  const row = rowOf(order);
  const { connection, badge } = badgeResponse(row).parse(approval);
  if (order.profile === 'reserved') {
    const expected = row.profile(pins.homeOrigin).pins;
    const home = personHomeAt(pins.homeOrigin, chainId);
    requireBadge(home && order.subject === home.issuer && pins.estate === home.estate &&
      expected.definitionDigest === pins.definitionDigest && expected.policyDigest === pins.policyDigest &&
      pins.definitionDigest === home.definitionDigest && pins.policyDigest === home.policyDigest);
  }
  const { subject, member, operation, keyId } = order;
  const { credential, definition, policy, facet, reservation } = badge;
  const { estate, homeOrigin } = pins;
  // A type this Home's estate issues, under a facet that names exactly this Home's list and nothing else.
  const facetTypes = estateVcFacetCredentialTypes(homeOrigin);
  requireBadge((row.key === 'reserved' || estateCredentialKeysAt(homeOrigin).includes(row.key)) &&
    facet.credentialTypes.length === facetTypes.length && facet.credentialTypes.every((t, i) => t === facetTypes[i]));
  // The name in the document is the name the evidence is about.
  if ('registered' in connection) requireBadge((credential.credentialSubject as { name?: unknown } | undefined)?.name === connection.receipt);
  const [vc, sd] = reservation.slots;
  requireBadge(subject !== member && keyId === estateIssuerKeyId(estate, VC_JOSE_SUITE) &&
    facet.subjectAgent === subject && facet.keyId === keyId && intentDigest(facet.publicKeyJwk) === intentDigest(pins.publicKeyJwk) &&
    reservation.operation === operation && reservation.issuer === 'eip155:' + chainId + ':' + subject &&
    reservation.policyDigest === pins.policyDigest && vc.list === keyId && sd.list === estateIssuerKeyId(estate, 'es256-sd-jwt'));
  const valid = row.interval(credential);
  requireBadge(valid);
  const from = seconds.parse(valid.from);
  const until = seconds.parse(valid.until);
  // The operator's pins decide the profile: Core checks the supplied definition and policy against them, and the
  // definition must be the row's (its id, and a badge only where the row is one).
  requireBadge(connection.estate === estate && connection.chainId === chainId && connection.member === member &&
    connection.operation === operation && connection.observedAt <= from && from <= now && now < until &&
    definition.id === row.typeId && (definition.openBadge?.achievementType ?? null) === row.achievementType &&
    checkIssuanceProfile(definition, policy, pins, {
      typeId: row.typeId, issuerKind: 'service', subjectKind: 'person', assurance: row.assurance,
      evidence: [{ kind: row.evidenceKind, observedAt: connection.observedAt }],
      suite: VC_JWT_TYP, statusMethod: 'BitstringStatusListEntry', issuedAt: from, expiresAt: until,
    }).decision === 'match');
  const expiresAt = Math.min(connection.expiresAt, connection.observedAt + Math.min(policy.maxEvidenceAgeSeconds, 300), until);
  requireBadge(now < expiresAt &&
    typeof credential.id === 'string' && credential.id.startsWith('urn:uuid:') && z.uuid().safeParse(credential.id.slice(9)).success &&
    row.matches(credential, { homeOrigin, issuerDid: 'did:web:' + new URL(homeOrigin).hostname + ':a:' + subject, chainId, member },
      { definition, policyDigest: pins.policyDigest }));
  const expectedStatus = bitstringStatusEntries({
    index: vc.index, revocationList: statusListUrl(homeOrigin, keyId, 'revocation'),
    suspensionList: statusListUrl(homeOrigin, keyId, 'suspension'),
  });
  requireBadge(intentDigest({ status: credential.credentialStatus }) === intentDigest({ status: expectedStatus }));
  return { credential, facet, expiresAt, credentialDigest: credentialDigestOf(credential),
    approvalDigest: intentDigest({ badge, connection }) };
}

/**
 * THE ROW'S EVIDENCE, CHECKED AGAIN BY THE LAYER THAT HOLDS THE APPROVAL (Ring 0 spec 465 §6.2.3: "the custody fact
 * is checked twice, by the approver and by the authority, each through the operator's own chain reader"). Call it
 * beside `checkEstateBadge`, on the same approval.
 *
 *   custody-session     The approval carries the credential the session was proved by. This layer reads custody of
 *                       the member's agent ITSELF (`ports.custodies`, its own chain reader). The approver's
 *                       `custody: true` is required by `checkEstateBadge` and is not this layer's check.
 *   mailbox-challenge   The approval carries the receipt. This layer verifies it with ITS OWN pinned verifier and
 *                       spends its `jti` in ITS OWN ledger, through the row's evidence check.
 *
 *   name-ownership      This layer asks the estate's registry ITSELF who owns the name.
 *
 *   reserved-session    This station checks the signed request against the pinned plan and its own final head.
 *
 * A layer with no reader for the row's evidence refuses: another layer's word is not enough.
 * Throws `estate_badge_denied`; returns nothing.
 */
export async function checkEstateBadgeEvidence(order: EstateBadgeOrder, chainId: number, pins: EstateBadgePolicy,
  approval: unknown, ports: Pick<EstateEvidencePorts, 'mailbox' | 'custodies' | 'reserved' | 'ownsName'> | undefined, now: number): Promise<void> {
  const row = rowOf(order);
  const { connection } = badgeResponse(row).parse(approval);
  if ('custody' in connection) requireBadge(typeof ports?.custodies === 'function');
  else if ('reserved' in connection) requireBadge(typeof ports?.reserved === 'function');
  else if ('registered' in connection) requireBadge(typeof ports?.ownsName === 'function');
  else requireBadge(ports?.mailbox && ports.mailbox.origin === pins.homeOrigin);
  const verdict = await row.evidence({ estate: pins.estate, chainId, member: order.member, operation: order.operation,
    observedAt: connection.observedAt,
    evidence: 'custody' in connection ? { kind: row.evidenceKind, custody: connection.credential } : { kind: row.evidenceKind, receipt: connection.receipt } },
  { ...ports, now: () => now });
  requireBadge(verdict === true);
}
