// The operator and the evidence authority check the same closed estate profile.
// None of these structures are accepted on the workload-facing endpoint.
import { z } from 'zod';
import { intentDigest } from '@agenticprimitives/delegation';
import {
  bitstringStatusEntries, checkIssuanceProfile, credentialDigestOf, matchesOpenBadge, VC_JOSE_SUITE, VC_JWT_TYP,
  type CredentialTypeDefinitionV1, type CredentialTypePolicyV1, type VcJwtIssuerFacet,
} from '@agenticprimitives/verifiable-credentials';
import { estateIssuerKeyId, statusListUrl } from '@ap-home/shared/estate-issuer-names';
import type { EstateBadgeOrder } from './client.js';

const digest = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/).transform(v => v as `0x${string}`);
const address = z.string().regex(/^0x(?!0{40}$)[0-9a-fA-F]{40}$/).transform(v => v.toLowerCase() as `0x${string}`);
const publicKeyJwk = z.strictObject({
  kty: z.literal('EC'), crv: z.literal('P-256'),
  x: z.string().regex(/^[\w-]{43}$/), y: z.string().regex(/^[\w-]{43}$/),
});
export const estateBadgeOrder = z.strictObject({
  kind: z.literal('estate-membership'), credentialType: z.literal('urn:ap:EstateMembership'),
  member: address, subject: address, operation: digest,
  keyId: z.string().regex(/^issuer-key:vc-jose:[a-z][a-z0-9-]{1,30}-connect-1$/),
  akcsKeyId: z.string().regex(/^[\w.:-]{1,200}$/),
});
export const estateBadgePolicy = z.strictObject({
  estate: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  homeOrigin: z.url({ protocol: /^https$/ }).refine(s => new URL(s).origin === s && !new URL(s).port),
  definitionDigest: digest, policyDigest: digest, publicKeyJwk,
});
export type EstateBadgePolicy = z.output<typeof estateBadgePolicy>;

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
export type EstateConnection = {
  estate: string; chainId: number; member: string; operation: string;
  accepted: boolean; custody: boolean; observedAt: number; expiresAt: number;
};

const slot = z.strictObject({ list: z.string(), index: z.number().int().nonnegative() });
const seconds = z.number().int().positive();
const badgeResponse = z.strictObject({
  connection: z.strictObject({
    estate: z.string(), chainId: seconds, member: address, operation: digest,
    accepted: z.literal(true), custody: z.literal(true), observedAt: seconds, expiresAt: seconds,
  }),
  badge: z.strictObject({
    credential: z.record(z.string(), z.unknown()),
    // Core validates the complete definition and policy before checking the pins.
    definition: z.custom<CredentialTypeDefinitionV1>(v => !!v && typeof v === 'object'),
    policy: z.custom<CredentialTypePolicyV1>(v => !!v && typeof v === 'object'),
    facet: z.strictObject({
      subjectAgent: address, keyId: z.string(), suite: z.literal(VC_JOSE_SUITE), publicKeyJwk,
      credentialTypes: z.tuple([z.literal('OpenBadgeCredential'),z.literal('urn:ap:EstateMembership')]),
    }),
    reservation: z.strictObject({
      operation: digest, issuer: z.string(), policyDigest: digest, slots: z.tuple([slot, slot]),
    }),
  }),
});
function requireBadge(allowed: unknown): asserts allowed {
  if (!allowed) throw Error('estate_badge_denied');
}

export function checkEstateBadge(order: EstateBadgeOrder, chainId: number, pins: EstateBadgePolicy,
  approval: unknown, now: number) {
  const { connection, badge } = badgeResponse.parse(approval);
  const { subject, member, operation, keyId } = order;
  const { credential, definition, policy, facet, reservation } = badge;
  const { estate, homeOrigin } = pins;
  const [vc, sd] = reservation.slots;
  requireBadge(subject !== member && keyId === estateIssuerKeyId(estate, VC_JOSE_SUITE) &&
    facet.subjectAgent === subject && facet.keyId === keyId && intentDigest(facet.publicKeyJwk) === intentDigest(pins.publicKeyJwk) &&
    reservation.operation === operation && reservation.issuer === 'eip155:' + chainId + ':' + subject &&
    reservation.policyDigest === pins.policyDigest && vc.list === keyId && sd.list === estateIssuerKeyId(estate, 'es256-sd-jwt'));
  const from = seconds.parse(credential.nbf);
  const until = seconds.parse(credential.exp);
  requireBadge(connection.estate === estate && connection.chainId === chainId && connection.member === member &&
    connection.operation === operation && connection.observedAt <= from && from <= now && now < until &&
    definition.id === order.credentialType && definition.openBadge?.achievementType === 'Membership' &&
    checkIssuanceProfile(definition, policy, pins, {
      typeId: order.credentialType, issuerKind: 'service', subjectKind: 'person', assurance: 'estate-roster',
      evidence: [{ kind: 'custody-session', observedAt: connection.observedAt }],
      suite: VC_JWT_TYP, statusMethod: 'BitstringStatusListEntry', issuedAt: from, expiresAt: until,
    }).decision === 'match');
  const expiresAt = Math.min(connection.expiresAt, connection.observedAt + Math.min(policy.maxEvidenceAgeSeconds, 300), until);
  requireBadge(now < expiresAt && credential.iss === 'did:web:' + new URL(homeOrigin).hostname + ':a:' + subject &&
    typeof credential.id === 'string' && credential.id.startsWith('urn:uuid:') && z.uuid().safeParse(credential.id.slice(9)).success &&
    matchesOpenBadge(credential, definition, pins.policyDigest, 'did:pkh:eip155:' + chainId + ':' + member));
  const expectedStatus = bitstringStatusEntries({
    index: vc.index, revocationList: statusListUrl(homeOrigin, keyId, 'revocation'),
    suspensionList: statusListUrl(homeOrigin, keyId, 'suspension'),
  });
  requireBadge(intentDigest({ status: credential.credentialStatus }) === intentDigest({ status: expectedStatus }));
  return { credential, facet, expiresAt, credentialDigest: credentialDigestOf(credential),
    approvalDigest: intentDigest({ badge, connection }) };
}
