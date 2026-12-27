// ACCOUNT-ONLY EMAIL VERIFIED: what it is (Ring 0 spec 469; docs/runbooks/account-only-email.md).
//
// The estate's Email Verified as an issuer ACCOUNT signs it (`did:pkh`, `ApAccountProofV1`), so a verifier needs the
// chain and nothing of the estate's. It says the same thing as the web-issued credential, under the same type
// definition. Its POLICY is another one, because the proof and the status methods are: so its policy digest differs,
// and no approval of the web policy covers it.
//
// It is deliberately NOT a row of the estate's credential table. The estate's 30-day standing approval S is derived
// from every row, so a row here would widen S. This type is approved by its own standing approval S2 and by no other.
import { credentialProfileDigests, type CredentialTypeDefinitionV1, type CredentialTypePolicyV1, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { accountDigest, type AccountAgreementPins } from '@agenticprimitives/verifiable-credentials/account';
import { ESTATE_CREDENTIAL_TYPE_NAMES } from '@ap-home/shared/estate-credential-types';
import type { Address } from 'viem';
import { ESTATE_CREDENTIAL_TYPES } from '../estate-credential-types.js';

const names = ESTATE_CREDENTIAL_TYPE_NAMES.email;
/** The `type` entry of the credential. The account profile takes a plain term, not a URN. */
export const ACCOUNT_EMAIL_TYPE = 'EstateEmailVerified';
export const ACCOUNT_EMAIL_CLAIMS = Object.freeze({ mailboxVerified: true });
export const ACCOUNT_EMAIL_TERMS = 'urn:ap:estate-email-verified:account:terms:v1';
export const ACCOUNT_EMAIL_RULE = names.ruleId;
export const ACCOUNT_EMAIL_LIFETIME_SECONDS = names.lifetimeSeconds;
/** S2's own maximum. */
export const ACCOUNT_STANDING_MAX_SECONDS = 7 * 24 * 60 * 60;
/** The limits both sides of the agreement keep. Public, and part of the agreement's digest. */
export const ACCOUNT_AGREEMENT_LIMITS = Object.freeze({ clockSkewSeconds: 5, maxHeadAgeSeconds: 120, maxSubjectControlSeconds: 60, maxAnchorDelaySeconds: 600 });

/** The key id S2 names. It can never be the vc+jwt facet's id, which is the one S names. */
export const accountIssuerKeyId = (estate: string): string => `issuer-key:account:${estate}-connect-1`;

export function accountEmailProfile(homeOrigin: string): { definition: CredentialTypeDefinitionV1; policy: CredentialTypePolicyV1; definitionDigest: Hex32; policyDigest: Hex32 } {
  const web = ESTATE_CREDENTIAL_TYPES.email.profile(homeOrigin);
  const definition = web.definition as unknown as CredentialTypeDefinitionV1;
  const policy = { ...(web.policy as unknown as CredentialTypePolicyV1), suites: ['ApAccountProofV1'], statusMethods: ['ApEasRevocationV1', 'ApAccountSuspensionV1'] };
  return { definition, policy, ...credentialProfileDigests(definition, policy) };
}

/** What a verifier must know about the chain, and pins: public values only. */
export interface AccountNetworkPins {
  chainId: number;
  genesisHash: Hex32;
  registry: { address: Address; codeHash: Hex32 };
  approvedAccounts: { codeHashes: readonly Hex32[]; implementations: readonly Address[] };
}

/** The agreement two parties make once, out of band: this document's digest is in every credential. */
export function accountEmailAgreement(network: AccountNetworkPins, homeOrigin: string) {
  const { definitionDigest, policyDigest } = accountEmailProfile(homeOrigin);
  const document = {
    type: 'ApAccountCredentialAgreementV1', network: { chainId: network.chainId, genesisHash: network.genesisHash, head: 'finalized', registry: network.registry, approvedAccounts: network.approvedAccounts },
    termsContext: ACCOUNT_EMAIL_TERMS, definitions: [{ credentialType: ACCOUNT_EMAIL_TYPE, definitionDigest, policyDigest, claims: Object.keys(ACCOUNT_EMAIL_CLAIMS) }],
    ...ACCOUNT_AGREEMENT_LIMITS,
  };
  const pins: AccountAgreementPins = {
    digest: accountDigest(document), chainId: network.chainId, termsContext: ACCOUNT_EMAIL_TERMS, ...ACCOUNT_AGREEMENT_LIMITS,
    definitions: [{ credentialType: ACCOUNT_EMAIL_TYPE, definitionDigest, policyDigest, claims: Object.keys(ACCOUNT_EMAIL_CLAIMS), acceptsClaims: (c) => c['mailboxVerified'] === true }],
  };
  return { document, pins };
}
