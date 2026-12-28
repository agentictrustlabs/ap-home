// Spec 470. Finish one approved deposit. No signing, enrollment or presentation port.
import { accountDigest, parseDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { membershipRecordKey } from './org-membership-record.js';
import { parseMembershipOrder, type MembershipOrder } from './organization-member-authority.js';
import { finishOrganizationMember, roster, type OrganizationMemberIssuer } from './organization-member-issue.js';
import { membershipDeliveryJobSchema, type MembershipDeliveryJob, type MembershipDeliveryResult } from './organization-member-outbox.js';
import { membershipScope } from './organization-member-profile.js';
import { pilot } from './organization-member-providers.js';
import { organizationRequestDigest, organizationRequestKey } from './organization-member-request.js';

export interface MembershipDeliverySource {
  release(ref: MembershipDeliveryJob): Promise<{ order: MembershipOrder; credential: string; opening: string } | null>;
  current(ref: MembershipDeliveryJob): Promise<boolean>;
}
export interface MembershipDeliveryPorts {
  now(): number;
  chainId: number;
  pilot: string;
  source: MembershipDeliverySource;
  holder: Pick<OrganizationMemberIssuer, 'verifyForHolder' | 'receiveOnce'>;
  readSubjectRecord(org: string, key: string): Promise<unknown>;
  writeSubjectRecord(org: string, key: string, record: unknown, operationId: string): Promise<{ ok: boolean }>;
}

export async function runMembershipDelivery(input: unknown, p: MembershipDeliveryPorts): Promise<MembershipDeliveryResult> {
  const parsed = membershipDeliveryJobSchema.safeParse(input);
  if (!parsed.success) return 'refused';
  const ref = Object.freeze(parsed.data);
  let s;
  try { s = pilot.parse(JSON.parse(p.pilot)); } catch { return 'refused'; }
  const { org, chainId, profile, validFrom, validUntil } = s;
  let latest = p.now();
  const live = () => {
    const t = p.now();
    if (!Number.isSafeInteger(t) || t < latest || t < validFrom || t >= validUntil) return false;
    latest = t;
    return true;
  };
  if (p.chainId !== chainId || ref.agreementDigest !== s.agreementDigest || !live()) return 'refused';
  try {
    const released = await p.source.release(ref);
    if (!released || !live()) return 'refused';
    const order = parseMembershipOrder(released.order, chainId, org, latest);
    if (!order || order.agreementDigest !== ref.agreementDigest || order.reservation !== ref.reservation ||
        order.bindingDigest !== ref.bindingDigest || order.definitionDigest !== s.definitionDigest ||
        order.policyDigest !== s.policyDigest) return 'refused';
    const member = parseDidPkhEip155(order.subject)?.address;
    if (!member || !s.participants.includes(accountDigest(membershipScope(chainId, org, member, profile)))) return 'refused';

    const request = await p.readSubjectRecord(org, organizationRequestKey(profile, member));
    if (organizationRequestDigest(request, org, member, profile) !== order.requestDigest) return 'refused';
    const r = roster.safeParse(await p.readSubjectRecord(org, membershipRecordKey(member)));
    if (!r.success || r.data.memberAgent !== member || r.data.organizationAgent !== org ||
        r.data.admittedAt !== order.admittedAt || !live()) return 'refused';

    const result = await finishOrganizationMember(order, {
      reservation: ref.reservation, bindingDigest: ref.bindingDigest, credential: released.credential, opening: released.opening,
    }, org, member, {
      now: () => live() ? latest : NaN,
      verifyForHolder: (...args) => p.holder.verifyForHolder(...args),
      receiveOnce: (...args) => p.holder.receiveOnce(...args),
    }, (...args) => p.writeSubjectRecord(...args), async () => live() && await p.source.current(ref) === true && live());
    if ('delivered' in result) return 'delivered';
    return ['account_verification_unavailable', 'account_delivery_refused'].includes(result.code) ? 'retry' : 'refused';
  } catch {
    // An unavailable service or a lost reply can only retry the identical reference.
    return 'retry';
  }
}
