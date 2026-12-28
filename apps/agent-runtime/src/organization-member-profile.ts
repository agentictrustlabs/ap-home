// Spec 470 §5.1. Product choice for a NEW organization membership only.
// Resolve it before consent or reservation. Never use this to interpret a signed proof.
import { z } from 'zod';

const defaultProfile = 'ap-account-v1';
export const membershipAccountProfiles = [defaultProfile, 'ap-sa-v1'] as const;
export const membershipAddress = z.string().toLowerCase().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/);
export const membershipDigest = z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/);
export const membershipProfile = z.enum(membershipAccountProfiles);

export function withMembershipProfile(args: Record<string, unknown>) {
  // Only absence selects PKH. An explicitly invalid selector must fail validation.
  return Object.hasOwn(args, 'accountProfile') ? args : { ...args, accountProfile: defaultProfile };
}

export function membershipScope(
  chainId: number, org: string, member: string, profile: z.infer<typeof membershipProfile>,
) {
  const method = profile === 'ap-account-v1' ? 'did:pkh:' : 'did:sa:';
  const organization = `eip155:${chainId}:${org}`;
  return Object.freeze({
    profile, credentialType: 'OrganizationMember' as const, organization,
    issuer: method + organization, subject: method + `eip155:${chainId}:${member}`,
  });
}
