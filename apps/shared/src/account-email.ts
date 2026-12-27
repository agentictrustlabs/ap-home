// ACCOUNT-ONLY EMAIL VERIFIED: what the person's vault keeps, and what the Home is shown.
//
// Its own record, beside `credential.estate-email:home` (the web-issued one) and never in its place. The record type is
// under `credential.received:`, which the grant the Home signs today carries. A person with an older grant is asked
// to renew it, as for any other record.
export const ACCOUNT_EMAIL_HOLDER_RECORD = 'credential.received:account-email' as const;
export const ACCOUNT_EMAIL_RECORD_TYPE = 'ap.home-account-email.v1' as const;
/** The one flag its own ceremony sends to the person's object. */
export const ACCOUNT_EMAIL_HOLDER_FLAG = 'accountEmail' as const;

export interface AccountEmailRecord {
  type: typeof ACCOUNT_EMAIL_RECORD_TYPE;
  /** The holder's account, `did:pkh:eip155:<chain>:<address>`. */
  subject: string;
  revision: number;
  /** The signed credential, whole: it verifies with the chain and no service of the estate's. */
  credential: object;
  /** The private salt of its commitment on chain. A verifier needs it; nobody else should have it. */
  anchorSalt: string;
  /** The agreement document whose digest the credential names. Public. */
  agreement: object;
}
/** What the person downloads: all that a stranger needs to check the credential with the chain alone. The salt opens its
 *  commitment on chain, so whoever is given this file can read its standing there. */
export interface AccountEmailFile { credential: object; anchorSalt: string; agreement: object }
export type AccountEmailStanding = 'valid' | 'suspended' | 'revoked' | 'expired' | 'unknown';
export interface AccountEmailView {
  held: boolean;
  /** Signed, and its record on chain is not final yet. Asking again finishes it. */
  pending?: boolean;
  /** A fresh mailbox code is needed first. */
  codeNeeded?: boolean;
  standing?: AccountEmailStanding;
  issuer?: string; validFrom?: string; validUntil?: string;
}
/** The record as the person's object accepts it from the ceremony: this person's, one revision forward. */
export function isAccountEmailRecord(v: unknown, chainId: number, person: string): v is AccountEmailRecord {
  const r = v as AccountEmailRecord | null;
  return !!r && typeof r === 'object' && Object.keys(r).sort().join() === 'agreement,anchorSalt,credential,revision,subject,type' && r.type === ACCOUNT_EMAIL_RECORD_TYPE &&
    r.subject.toLowerCase() === `did:pkh:eip155:${chainId}:${person.toLowerCase()}` && Number.isSafeInteger(r.revision) && r.revision > 0 &&
    /^0x[0-9a-f]{64}$/.test(r.anchorSalt) && !!r.credential && typeof r.credential === 'object' && !!r.agreement && typeof r.agreement === 'object';
}
