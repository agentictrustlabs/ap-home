// Spec 470 §5.1. A member requests exactly one credential. The request cannot
// authorize the organization's signing action or release a presentation.
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { REQUEST_PREFIX } from './credential-request.js';
import type { HarnessDeps } from './harness-run.js';
import {
  membershipAddress, membershipDigest, membershipProfile, membershipScope, withMembershipProfile,
} from './organization-member-profile.js';

const input = z.strictObject({
  org: membershipAddress, credentialType: z.literal('OrganizationMember'), accountProfile: membershipProfile,
});
const prepared = z.strictObject({ scopeDigest: membershipDigest, requestDigest: membershipDigest });

export interface OrganizationMemberRequester {
  /** Obtain the member's approval for exactly this issuer, subject, profile and a pinned agreement.
   * Authenticate the issuer, keep the control proof private and return its request reference.
   * Reuse a pending approved request under the same scope. Never issue from this operation. */
  prepareOrResume(scope: ReturnType<typeof membershipScope>): Promise<z.infer<typeof prepared> | null>;
}

const requestRecord = z.strictObject({
  type: z.literal('ap.organization-member-request.v1'), org: membershipAddress, member: membershipAddress,
  accountProfile: membershipProfile, requestDigest: membershipDigest,
});

export const organizationRequestKey = (profile: z.infer<typeof membershipProfile>, member: string) =>
  `${REQUEST_PREFIX}organization:${profile}:${member}`;

export function organizationRequestDigest(record: unknown, org: string, member: string, profile: z.infer<typeof membershipProfile>) {
  const r = requestRecord.safeParse(record);
  return r.success && r.data.org === org && r.data.member === member && r.data.accountProfile === profile
    ? r.data.requestDigest : null;
}

const refusal = (code: string) => ({ code, refused: 'The membership credential request could not be confirmed.' });

export async function requestOrganizationMember(
  deps: Pick<HarnessDeps, 'organizationMemberRequester' | 'memberRoleAt' | 'writeSubjectRecord'>,
  chainId: number, person: string | undefined, args: Record<string, unknown>,
) {
  const parsed = input.safeParse(withMembershipProfile(args));
  const who = membershipAddress.safeParse(person);
  if (!parsed.success || !who.success || who.data === parsed.data.org || !Number.isSafeInteger(chainId) || chainId <= 0)
    return refusal('account_request_invalid');
  const requester = deps.organizationMemberRequester;
  if (!requester || !deps.memberRoleAt || !deps.writeSubjectRecord) return refusal('account_request_unconfigured');
  const { org, accountProfile } = parsed.data;
  const member = who.data;
  try {
    const standing = await deps.memberRoleAt(org, member);
    if (!standing) return refusal('org_unreadable');
    if (!standing.membership || standing.ended || standing.membership.endedAt !== undefined) return refusal('not_a_member');
    const scope = membershipScope(chainId, org, member, accountProfile);
    const receipt = prepared.safeParse(await requester.prepareOrResume(scope));
    if (!receipt.success || receipt.data.scopeDigest !== accountDigest(scope)) return refusal('account_request_refused');
    // Separate key from the anonymous OpenAC request. Store no proof, credential or device material.
    const { requestDigest } = receipt.data;
    const key = organizationRequestKey(accountProfile, member);
    const record = { type: 'ap.organization-member-request.v1', org, member, accountProfile, requestDigest };
    const write = await deps.writeSubjectRecord(org, key, record, requestDigest);
    if (write.ok !== true) return refusal('account_request_refused');
    return { requested: true, credentialType: scope.credentialType, accountProfile,
      answer: 'Your organization received the membership credential request. A steward must approve issuance.' };
  } catch {
    return refusal('account_request_unavailable');
  }
}
