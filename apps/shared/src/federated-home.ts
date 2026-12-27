// The only public projection of a holder's Spec 462 ceremony. Credentials,
// proofs, private references and verification receipts remain server-side.
export type BadgeType = 'EmailVerified' | 'NameRegistered' | 'EstateMember';
export type Standing = 'valid' | 'suspended' | 'revoked' | 'unknown';
export interface Quote {
  operationId: string; subject: string; name: string; price: string; expiresAt: number;
  payer: string; beneficiary: string; rule: string; audience: string;
}
export type JourneyAction =
  | { action: 'status' | 'connect' | 'connect-and-save' | 'disconnect' | 'resend' | 'resume' | 'reconcile' }
  /** Ask the estate to attest this person's membership and keep the credential.
   * It does nothing when one is held or the estate does not offer the type. */
  | { action: 'join' }
  | { action: 'send'; email: string }
  | { action: 'restart'; email: string }
  | { action: 'confirm' | 'confirm-and-save'; code: string }
  | { action: 'accept' | 'decline'; type: BadgeType }
  | { action: 'quote'; name: string }
  /** Ask for a credential about a `.me` name this person already owns. */
  | { action: 'enrol'; name: string; /** Paid for a moment ago: wait a few seconds for it to arrive. */ justClaimed?: true }
  | { action: 'purchase'; operationId: string; consent: true };
/** A credential given to its holder, at their own request. */
export type HeldCredential = { format: 'vc+jwt'; mediaType: 'application/vc+jwt'; credential: string };
export type Purchase = { quote: Quote; state: 'quoted' | 'pending' | 'settled' | 'disputed' };
export type Display = Standing | 'offered' | 'none' | 'declined';
export interface JourneyView {
  email: Display; name: Display; member: Display; connected: boolean; connection: 'none' | 'code' | 'verified';
  /** This estate offers the member credential, so `join` can obtain one. */
  memberOffered?: true;
  /** The private mailbox needs its own current, user-approved delegation. */
  mailboxGrantRequired?: true;
  /** Present only after the person explicitly disconnected this mailbox. */
  emailDisconnected?: true;
  /** The holder confirms the pending request can no longer be completed. */
  emailRestartAvailable?: true;
  /** The first connection receipt expired. A pending offer may still be accepted. */
  emailReceiptExpired?: true;
  /** Public issuer from the pinned profile, only for a currently verified VC. */
  emailIssuerDid?: string;
  /** When a currently verified credential ends (ISO time), read from the credential the holder verified. */
  emailValidUntil?: string;
  nameValidUntil?: string;
  /** Delay before another send to this mailbox, calculated by Home. */
  retryAfterSeconds?: number;
  protectedNaming: boolean; purchase?: Purchase;
  /** This Home can ask the naming issuer about a name the person already owns. */
  nameEnrolment?: true;
  /** The name being enrolled and how far it got. `pending` may be retried. */
  enrolment?: { name: string; state: 'pending' | 'recorded' | 'refused' };
}
