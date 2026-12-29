// ESTATE MEMBERSHIP — what the Home and its agent runtime must agree on: the type's id, the holder's record name and
// the view the browser is given. The credential itself, and every check on it, live in the runtime
// (apps/agent-runtime/src/estate-membership.ts); the browser sees standing, never the credential, unless the holder
// asks to export it.

import { ESTATE_CREDENTIAL_TYPE_NAMES, type EstateCredentialTypeKey } from './estate-credential-types';

/** The type a town accredits an estate for (ap-studio `estate-accreditation.mjs`), and the achievement's id. */
export const ESTATE_MEMBERSHIP_TYPE = ESTATE_CREDENTIAL_TYPE_NAMES.member.typeId;
/** The holder's record, one per person per estate, compare-and-set on `revision`. */
export const ESTATE_MEMBERSHIP_RECORD = ESTATE_CREDENTIAL_TYPE_NAMES.member.holderRecord;
/** Email Verified as this estate observed it (Ring 0 spec 465 §6.3): the type's id and the holder's record. */
export const ESTATE_EMAIL_TYPE = ESTATE_CREDENTIAL_TYPE_NAMES.email.typeId;
export const ESTATE_EMAIL_RECORD = ESTATE_CREDENTIAL_TYPE_NAMES.email.holderRecord;

/** What a read of the credential found. `unknown` is never treated as valid, and never as absent (fail closed). */
export type MembershipStanding = 'valid' | 'suspended' | 'revoked' | 'expired' | 'unknown';

export interface MembershipView {
  held: boolean;
  /** The estate has been asked and has not answered with a credential yet (its status is being published). */
  pending?: true;
  /** With `pending`: the estate has signed the credential and is waiting to deliver it under its published status.
   *  It is not held and not valid for anybody yet. Absent while the estate has not signed (it is still checking). */
  signed?: true;
  standing?: MembershipStanding;
  issuer?: string;
  validFrom?: string;
  validUntil?: string;
  /** Name Registered only: the name the credential states. */
  name?: string;
}

/** What the person's Home may ask of the membership ceremony (`POST /session/estate-membership`).
 *
 *  `types` is optional. Without it the request is about Estate Member only and the reply is one `MembershipView` (or
 *  one `MembershipExport`), as before the estate issued a second type. With it the reply is `EstateCredentialResults`:
 *  one entry per type asked. `receipt` is the mailbox challenge receipt (a compact JWS) the `email` type is issued
 *  from; it is read only by `connect`, and only for that type. */
export type MembershipAction =
  | { action: 'status'; types?: EstateCredentialTypeKey[] }
  | { action: 'connect'; types?: EstateCredentialTypeKey[]; receipt?: string }
  | { action: 'export'; types?: EstateCredentialTypeKey[] };
export interface MembershipExport { format: 'vc+jwt'; mediaType: 'application/vc+jwt'; credential: string; verify: Record<string, string> }
/** The reply when the request named `types`: a view per type, or for `export` the credential or `not_exportable`. */
export interface EstateCredentialResults {
  results: Partial<Record<EstateCredentialTypeKey, MembershipView | MembershipExport | { error: 'not_exportable' }>>;
}
