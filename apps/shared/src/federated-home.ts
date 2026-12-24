// The only public projection of a holder's Spec 462 ceremony. Credentials,
// proofs, private references and verification receipts remain server-side.
export type BadgeType = 'EmailVerified' | 'NameRegistered';
export type Standing = 'valid' | 'suspended' | 'revoked' | 'unknown';
export interface Quote {
  operationId: string; subject: string; name: string; price: string; expiresAt: number;
  payer: string; beneficiary: string; rule: string; audience: string;
}
export type JourneyAction =
  | { action: 'status' | 'connect' | 'connect-and-save' | 'disconnect' | 'resend' | 'resume' | 'reconcile' }
  | { action: 'send'; email: string }
  | { action: 'restart'; email: string }
  | { action: 'confirm' | 'confirm-and-save'; code: string }
  | { action: 'accept' | 'decline'; type: BadgeType }
  | { action: 'quote'; name: string }
  | { action: 'purchase'; operationId: string; consent: true };
export type Purchase = { quote: Quote; state: 'quoted' | 'pending' | 'settled' | 'disputed' };
export type Display = Standing | 'offered' | 'none' | 'declined';
export interface JourneyView {
  email: Display; name: Display; connected: boolean; connection: 'none' | 'code' | 'verified';
  /** The private mailbox needs its own current, user-approved delegation. */
  mailboxGrantRequired?: true;
  /** Present only after the person explicitly disconnected this mailbox. */
  emailDisconnected?: true;
  /** The holder confirms the pending request can no longer be completed. */
  emailRestartAvailable?: true;
  /** This confirmation accepted the code, but the issuer has no offer yet.
   * Returned only on that confirmation or resume, never on a status read. */
  emailIssuancePending?: true;
  /** The first connection receipt expired. A pending offer may still be accepted. */
  emailReceiptExpired?: true;
  /** Public issuer from the pinned profile, only for a currently verified VC. */
  emailIssuerDid?: string;
  /** Delay before another send to this mailbox, calculated by Home. */
  retryAfterSeconds?: number;
  protectedNaming: boolean; purchase?: Purchase;
}
