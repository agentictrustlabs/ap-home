// Spec 470. Optional public grant, independent of the ordinary issuer
// ceremony. Only the exact wire from plan-reserved-member.mts is accepted.
// Rebuilding does not make a new approval, renew this one or infer approval
// from a file. Each runtime still checks validity, approval and revocation.
import { isDeepStrictEqual as same } from 'node:util';
import {
  APPROVED_DIGEST_SENTINEL, ISSUANCE_CAPABILITY, ISSUANCE_RAR_TYPE, ROOT_AUTHORITY,
  issuanceHandler, issuanceTypeToken, type MandateRequirementV1, type StandingWireV1,
} from '@agenticprimitives/delegation';
import { personHomeAt, PERSON_HOMES } from '../../apps/shared/src/person-access.ts';
import type { AuthorityConfig } from '../../apps/agent-runtime/src/evidence/authority.ts';
import { estateCredentialType } from '../../apps/agent-runtime/src/estate-credential-types.ts';
import { ISSUANCE_STANDING_SECONDS, ISSUANCE_STANDING_TEMPLATE, parseIssuanceStanding, standingPinsOf } from '../../apps/agent-runtime/src/evidence/issuance-standing.ts';
import { authorityConfigOf, type IssuanceFacts } from './estate-issuance-steps.mts';

const need: (ok: unknown) => asserts ok = (ok) => {
  if (!ok) throw Error('invalid reserved membership standing');
};

export function validateReservedStanding(text: string,
  config: Pick<AuthorityConfig, 'audience' | 'enforcers' | 'facets'> | ReturnType<typeof authorityConfigOf>,
): StandingWireV1 {
  need(text.length <= 16384);
  const row = estateCredentialType('reserved');
  const members = config.facets.filter(f => f.credentialType === row.typeId && !('profile' in f && f.profile));
  const member = members[0];
  const home = PERSON_HOMES.find(h => h.iss === member?.badge?.homeOrigin);
  need(home);
  const deployed = estateCredentialType('member').profile(home.iss).pins;
  need(members.length === 1 && member?.kind === 'estate-membership' && member.standing &&
    member.subject === home.issuer && member.badge?.estate === home.estate && member.badge.homeOrigin === home.iss &&
    member.badge.definitionDigest === deployed.definitionDigest &&
    member.badge.policyDigest === deployed.policyDigest && deployed.definitionDigest === home.definitionDigest &&
    deployed.policyDigest !== home.policyDigest &&
    same(row.profile(home.iss).pins, { definitionDigest: home.definitionDigest, policyDigest: home.policyDigest }));

  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw Error('invalid reserved membership standing JSON'); }
  need(raw !== null && typeof raw === 'object' && !Array.isArray(raw));
  const s = parseIssuanceStanding(raw); // verifies delegation hash, capability and sentinel
  const { validAfter, validUntil } = s.requirement;
  const { salt } = s.wire;
  need(typeof salt === 'string' && /^(0|[1-9]\d{0,38})$/.test(salt) && BigInt(salt) < (1n << 128n) &&
    typeof validAfter === 'number' && Number.isSafeInteger(validAfter) && validAfter > 0 &&
    Number.isSafeInteger(validUntil) && validUntil - validAfter >= 3660 && validUntil - validAfter <= ISSUANCE_STANDING_SECONDS + 60 &&
    typeof s.grantedAt === 'string' && new Date(s.grantedAt).toISOString() === s.grantedAt &&
    Math.abs(Math.floor(Date.parse(s.grantedAt) / 1000) - validAfter - 60) <= 1);
  need(s.ref !== member.standing.standingHash && s.delegationManager.toLowerCase() === config.enforcers.delegationManager &&
    same(Object.fromEntries(Object.entries(s.enforcers).map(([key, value]) => [key, value.toLowerCase()])), config.enforcers));

  // Reconstruct the complete requirement and its exact signed caveats. Hashing
  // alone does not cover the descriptive fields, caveat args or extra JSON.
  const requirement: StandingWireV1['requirement'] = {
    type: ISSUANCE_RAR_TYPE, actions: ['issue', ISSUANCE_CAPABILITY], validAfter, validUntil, locations: [home.issuer],
    limits: {
      types: JSON.stringify([issuanceTypeToken({ credentialTypeDigest: home.definitionDigest, policyDigest: home.policyDigest })]),
      issuerKeyIds: JSON.stringify([member.keyId]), audiences: JSON.stringify([config.audience]), ruleIds: JSON.stringify([row.ruleId]),
    },
  };
  need(same(s, {
    v: 1, template: ISSUANCE_STANDING_TEMPLATE, capability: ISSUANCE_CAPABILITY, ref: s.ref,
    chainId: home.chainId, delegationManager: s.delegationManager, enforcers: s.enforcers, grantedAt: s.grantedAt,
    requirement, wire: {
      delegator: home.issuer, delegate: member.standing.approver, authority: ROOT_AUTHORITY,
      caveats: issuanceHandler.toCaveats(requirement as MandateRequirementV1, s.enforcers),
      salt, signature: APPROVED_DIGEST_SENTINEL,
    },
  }));
  return s;
}

export function withReservedStanding(facts: IssuanceFacts, text: string): IssuanceFacts {
  const home = personHomeAt(facts.homeOrigin, facts.chainId);
  need(home && !facts.reserved && facts.estate === home.estate && facts.record.estate === home.estate && facts.record.signing === 'direct');
  const s = validateReservedStanding(text, authorityConfigOf(facts));
  return { ...facts, reserved: {
    typeId: estateCredentialType('reserved').typeId, policyDigest: home.policyDigest, standing: standingPinsOf(s), wire: JSON.stringify(s),
  } };
}
