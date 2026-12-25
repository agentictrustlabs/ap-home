// ESTATE MEMBERSHIP — what the Home and its agent runtime must agree on: the type's id, the holder's record name and
// the view the browser is given. The credential itself, and every check on it, live in the runtime
// (apps/agent-runtime/src/estate-membership.ts); the browser sees standing, never the credential, unless the holder
// asks to export it.

/** The type a town accredits an estate for (ap-studio `estate-accreditation.mjs`), and the achievement's id. */
export const ESTATE_MEMBERSHIP_TYPE = 'urn:ap:EstateMembership' as const;
/** The holder's record, one per person per estate, compare-and-set on `revision`. */
export const ESTATE_MEMBERSHIP_RECORD = 'credential.membership:home' as const;

/** What a read of the credential found. `unknown` is never treated as valid, and never as absent (fail closed). */
export type MembershipStanding = 'valid' | 'suspended' | 'revoked' | 'expired' | 'unknown';

export interface MembershipView {
  held: boolean;
  /** The estate has been asked and has not answered with a credential yet (its status is being published). */
  pending?: true;
  standing?: MembershipStanding;
  issuer?: string;
  validFrom?: string;
  validUntil?: string;
}

/** What the person's Home may ask of the membership ceremony (`POST /session/estate-membership`). */
export type MembershipAction = { action: 'status' } | { action: 'connect' } | { action: 'export' };
export interface MembershipExport { format: 'vc+jwt'; mediaType: 'application/vc+jwt'; credential: string; verify: Record<string, string> }
