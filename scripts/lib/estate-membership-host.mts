// Managed operator host only, beside the estate's publication host. It joins the issuer vault's status acts with the
// estate's pinned membership profile and serves the estate runtime's one caller. The operator supplies every
// authority port: the vault under its external key, the live authorization readers, the finality reader, the
// observer, the roster decision and the issuer's transaction ceremony. Nothing here holds a signing key.
import type { VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusActs, type IssuerActOptions } from '../../apps/vault/src/credential-status-acts.ts';
import { createPublicationJournal } from '../../apps/vault/src/issuer-publication-journal.ts';
import { createMembershipIssuance, membershipIssuanceEndpoint, type MembershipIssuanceOptions } from '../../apps/vault/src/estate-membership-issuance.ts';
import { approvedMembershipBadge, membershipBadge, type MembershipIssuerSettings } from '../../apps/agent-runtime/src/estate-membership-issuer.ts';
import { estateMembershipProfile } from '../../apps/agent-runtime/src/estate-membership.ts';

export interface MembershipHostAuthority extends IssuerActOptions,
  Pick<MembershipIssuanceOptions, 'acceptMember' | 'submit' | 'observe'> {
  /** The vc+jwt facet's public key, pinned from the approved installation. */
  publicKeyJwk: MembershipIssuanceOptions['pins']['publicKeyJwk'];
}

export function estateMembershipHost(settings: MembershipIssuerSettings, authority: MembershipHostAuthority, callerSha256: string) {
  const { acceptMember, submit, observe, publicKeyJwk, ...status } = authority;
  const issuer = settings.issuer.toLowerCase();
  if (status.profile.issuer.toLowerCase() !== issuer || status.profile.chainId !== settings.chainId || status.facets[0] !== settings.keyId)
    throw Error('membership_host_pins');
  const { pins } = estateMembershipProfile(settings.homeOrigin);
  const journal = createPublicationJournal(status);
  const service = createMembershipIssuance({
    acts: createIssuerStatusActs(status), finalizedHead: () => journal.readFinalizedHead('eip155:' + settings.chainId + ':' + issuer),
    vault: status.vault, now: status.now, acceptMember, submit, observe,
    pins: { estate: settings.estate, chainId: settings.chainId, issuer, policyDigest: pins.policyDigest, publicKeyJwk },
    badge: (connection, slots) => membershipBadge(settings, connection, slots),
  });
  return {
    service,
    /** Mount on the private service the runtime's `ESTATE_MEMBERSHIP_ISSUER` binding reaches. */
    endpoint: membershipIssuanceEndpoint(service, callerSha256),
    /** For the independent approver's `readApprovedBadge`, with the facet the approver resolved itself. */
    async approvedBadge(operation: `0x${string}`, facet: VcJwtIssuerFacet) {
      const kept = await service.approval(operation);
      return kept ? approvedMembershipBadge(settings, kept, facet) : null;
    },
    /** For the approver's `readConnection`: the fixed observation. Acceptance and custody are the approver's own reads. */
    async connection(operation: `0x${string}`) { return (await service.approval(operation))?.connection ?? null; },
  };
}
