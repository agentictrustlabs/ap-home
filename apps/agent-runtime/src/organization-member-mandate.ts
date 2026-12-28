// Spec 470. A submitted wire is never the source of the steward's standing or of the
// intended Ask step. The harness owns the live step, high-risk check and use ledger.
import { z } from 'zod';
import {
  CAPABILITY_RAR_TYPE, DEFAULT_SUBSET_HANDLERS, ROOT_AUTHORITY, methodSelector,
  readMandate, verifyLiveDelegation, type Delegation,
} from '@agenticprimitives/delegation';
import { accountDigest, parseDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { authorityConfig, wire } from './evidence/authority.js';
import { liveChecksOver, type BlockClient } from './evidence/chain.js';
import { membershipApprovalScopeSchema, type OrganizationMemberAuthorityPorts } from './organization-member-authority.js';
import type { MembershipMandateInput } from './organization-member-decisions.js';
import { membershipDigest, membershipScope } from './organization-member-profile.js';
import { pilot } from './organization-member-providers.js';

const address = z.string().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/).transform(a => a as `0x${string}`);
const target = z.strictObject({ org: address, member: address, steward: address, wire: z.unknown() });
const association = target.extend({
  mandateDigest: membershipDigest, intentDigest: membershipDigest, planDigest: membershipDigest,
  capability: z.literal('credential.issue'), freshUntil: z.int().positive(),
});
export const membershipAskSettings = z.strictObject({
  type: z.literal('ap.organization-member-ask.v1'), pilotDigest: membershipDigest,
  chainId: z.int().positive(), townEpoch: z.string().min(1).max(128), genesisHash: membershipDigest,
  tenantId: z.string().regex(/^[\w.:-]{1,200}$/), actor: address, validator: address,
  enforcers: authorityConfig.shape.enforcers.extend({ payloadClasses: address.optional() }),
});
type Scope = Parameters<OrganizationMemberAuthorityPorts['readMandate']>[0];
export interface MembershipAskEvidence {
  /** Confirm the actual active steward and the exact pending plan, request, church and member.
   * Persist a compare-only association under the source's own grant. Never execute or spend here. */
  bind(input: z.infer<typeof association>): Promise<{ mandateDigest: string } | null>;
  /** Return the original signed wire and a current scoped observation after checking the step,
   * applicable approvals and use ledger. A pending or denied step cannot authorize issuance. */
  current(scope: Scope): Promise<unknown>;
}
const current = z.strictObject({
  wire: z.unknown(), intentDigest: membershipDigest, planDigest: membershipDigest,
  capability: z.literal('credential.issue'), scopeDigest: membershipDigest,
  mandateDigest: membershipDigest, observedAt: z.int().nonnegative(), freshUntil: z.int().positive(),
});

export function membershipAskMandates(s: z.infer<typeof pilot>, config: z.infer<typeof membershipAskSettings>,
  evidence: MembershipAskEvidence, head: () => Promise<BlockClient & { stillCanonical(): Promise<boolean> }>, now: () => number) {
  if (config.pilotDigest !== accountDigest(s) || config.chainId !== s.chainId || config.actor === s.org)
    throw Error('membership_ask_unconfigured');
  const { chainId, org, profile } = s;
  const active = (t: number) => Number.isSafeInteger(t) && s.validFrom <= t && t < s.validUntil;
  async function check(input: MembershipMandateInput) {
    const { org: origin, member, steward, wire: raw } = target.parse(input);
    if (!active(now()) || origin !== org || new Set([org, member, steward, config.actor]).size !== 4 ||
        !s.participants.includes(accountDigest(membershipScope(chainId, org, member, profile)))) return null;
    const signed = wire.parse(raw) as Delegation;
    const { enforcers } = config;
    if (signed.delegator !== org || signed.delegate !== config.actor || signed.authority !== ROOT_AUTHORITY ||
        signed.caveats.some(c => c.args && c.args !== '0x')) return null;
    const m = readMandate(signed, CAPABILITY_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS);
    if (!m || !membershipDigest.safeParse(m.planDigest).success || !membershipDigest.safeParse(m.intentDigest).success ||
        !m.actions.includes('sel:' + methodSelector('credential.issue')) ||
        (m.locations?.length && !m.locations.some(x => x.toLowerCase() === org))) return null;
    const client = await head();
    const t = now(), at = Number(client.block.timestamp);
    if (!active(t) || !Number.isSafeInteger(at) || t < at || t - at > s.maxHeadAgeSeconds) return null;
    const result = await verifyLiveDelegation({
      delegation: signed, expectedDelegator: origin, expectedDelegate: config.actor, enforcers, now: t,
      checks: liveChecksOver(config, config.validator, 'issuer', client),
    });
    const freshUntil = Math.min(t + 60, at + s.maxHeadAgeSeconds + 1, s.validUntil, m.validUntil);
    if (!result.ok || !await client.stillCanonical() || now() < t || now() >= freshUntil) return null;
    return association.parse({ ...input, capability: 'credential.issue', mandateDigest: result.digest,
      intentDigest: m.intentDigest, planDigest: m.planDigest, freshUntil });
  }
  return {
    async bindMandate(input: MembershipMandateInput) {
      try {
        const checked = await check(structuredClone(input));
        if (!checked) return null;
        const answer = await evidence.bind(structuredClone(checked));
        return answer?.mandateDigest === checked.mandateDigest && active(now()) && now() < checked.freshUntil
          ? { mandateDigest: checked.mandateDigest } : null;
      } catch { return null; }
    },
    async readMandate(input: Scope) {
      try {
        const scope = membershipApprovalScopeSchema.parse(input), { steward } = scope;
        const member = parseDidPkhEip155(scope.subject)?.address;
        if (!member || !active(now()) || new Set([org, member, steward, config.actor]).size !== 4 || !s.participants.includes(accountDigest(membershipScope(chainId, org, member, profile))) ||
            Object.entries(membershipScope(chainId, org, member, profile)).some(([k, v]) => scope[k as keyof Scope] !== v)) return null;
        const x = current.parse(await evidence.current(scope));
        if (x.scopeDigest !== accountDigest(scope) || x.mandateDigest !== scope.mandateDigest ||
            x.observedAt > now() || x.freshUntil <= now() || x.freshUntil - x.observedAt > 60) return null;
        const checked = await check({ org, member, steward, wire: x.wire });
        if (!checked || x.mandateDigest !== checked.mandateDigest || x.planDigest !== checked.planDigest ||
            x.intentDigest !== checked.intentDigest || now() >= x.freshUntil) return null;
        return { capability: x.capability, scopeDigest: x.scopeDigest, organization: scope.organization,
          mandateDigest: x.mandateDigest, steward, observedAt: x.observedAt, freshUntil: Math.min(checked.freshUntil, x.freshUntil) };
      } catch { return null; }
    },
  };
}
