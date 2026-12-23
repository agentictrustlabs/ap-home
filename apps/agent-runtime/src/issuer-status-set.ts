// AP1 only verifies the federation issuer’s status publications. This is the
// signed revision input from the Home issuer, without its publishing runtime.
export type StatusPurpose = 'revocation' | 'suspension' | 'token';

export interface StatusRevisionInput {
  issuer: string;
  url: string;
  sequence: number;
  issuedAt: number;
  expiresAt: number;
  lists: Record<StatusPurpose, { url: string; body: string }>;
}
