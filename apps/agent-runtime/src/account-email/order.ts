// ONE ACCOUNT-ONLY EMAIL CREDENTIAL AS IT IS ASKED FOR, and the checks every layer makes of it with its OWN settings.
// The approver, the authority, the signer and the runtime's key entrypoint each call these; none takes another's word.
import { z } from 'zod';
import { recoverAddress, type Address, type Hex } from 'viem';
import {
  DEFAULT_SUBSET_HANDLERS, ISSUANCE_MANDATE_MAX_SECONDS, ISSUANCE_RAR_TYPE, hashDelegation, intentDigest, issuanceIntent, readMandate,
  type Delegation, type IssuanceStepV1,
} from '@agenticprimitives/delegation';
import { credentialDigestOf, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import {
  accountObjectFault, accountProofDigest, accountProofTypedData, formatDidPkhEip155, parseDidPkhEip155,
  type AccountCredentialBody, type AccountSecured,
} from '@agenticprimitives/verifiable-credentials/account';
import { ESTATE_CREDENTIAL_TYPES, MAILBOX_EVIDENCE_SECONDS, isReceiptJws, type EstateEvidencePorts } from '../estate-credential-types.js';
import { wire } from '../evidence/authority.js';
import { ACCOUNT_EMAIL_CLAIMS, ACCOUNT_EMAIL_LIFETIME_SECONDS, ACCOUNT_EMAIL_RULE, ACCOUNT_EMAIL_TERMS, ACCOUNT_EMAIL_TYPE } from './profile.js';
import { requireLive, requireResident, type AccountEmailSettings } from './settings.js';

export type AccountEmailCredential = AccountSecured<AccountCredentialBody>;
export interface AccountEmailOrder { type: 'AccountEmailOrderV1'; operation: Hex32; body: AccountCredentialBody; receipt: string }
const orderShape = z.strictObject({ type: z.literal('AccountEmailOrderV1'), operation: z.string().regex(/^0x(?!0{64}$)[0-9a-f]{64}$/), body: z.record(z.string(), z.unknown()), receipt: z.string() });
export const releaseShape = z.strictObject({ order: z.unknown(), mandate: wire, standing: wire });
const refuse = (word: string): never => { throw Error(word); };

/** One receipt is one operation: another code is another credential, the same code is the same one. */
export const accountEmailOperation = (s: Pick<AccountEmailSettings, 'issuer' | 'chainId'>, member: string, receipt: string): Hex32 =>
  intentDigest({ type: 'AccountEmailOperationV1', chainId: s.chainId, issuer: s.issuer, member, receipt }) as Hex32;

/** Is this body exactly the credential this path issues? Its ids and handles are free; nothing else is. */
export function checkAccountEmailBody(s: AccountEmailSettings, body: AccountCredentialBody): { member: Address; from: number; until: number } {
  const subject = parseDidPkhEip155((body as { credentialSubject?: { id?: unknown } })?.credentialSubject?.id);
  const from = Date.parse(body?.validFrom) / 1000;
  if (!subject || subject.chainId !== s.chainId || !Number.isSafeInteger(from) || !Array.isArray(body.credentialStatus)) return refuse('account_email_body_refused');
  const iso = (at: number) => new Date(at * 1000).toISOString().replace('.000Z', 'Z');
  const until = from + ACCOUNT_EMAIL_LIFETIME_SECONDS;
  const exact = {
    '@context': [body['@context']?.[0], ACCOUNT_EMAIL_TERMS], id: body.id, type: ['VerifiableCredential', ACCOUNT_EMAIL_TYPE], issuer: s.issuerDid, validFrom: iso(from), validUntil: iso(until),
    credentialSubject: { id: formatDidPkhEip155(subject), ...ACCOUNT_EMAIL_CLAIMS }, definitionDigest: s.definitionDigest, policyDigest: s.policyDigest,
    agreementDigest: s.agreement.digest, credentialStatus: body.credentialStatus,
  };
  try {
    // The closed shape first (contexts, ids, status entries, unsigned), then equality of every byte that is not free.
    accountProofTypedData('ApCredentialV1', body, { signer: s.issuerDid, agreementDigest: s.agreement.digest }, s.custodyEpoch);
    if (credentialDigestOf(body) !== credentialDigestOf(exact)) throw Error();
  } catch { return refuse('account_email_body_refused'); }
  return { member: subject.address.toLowerCase() as Address, from, until };
}

export interface CheckedOrder { order: AccountEmailOrder; member: Address; from: number; credentialDigest: Hex32; signingDigest: Hex32; step: IssuanceStepV1 }

/** S2 live, the resident on the list, the exact type and policy, the operation the receipt names, inside the code's five minutes. */
export function checkAccountEmailOrder(s: AccountEmailSettings, input: unknown, now: number): CheckedOrder {
  requireLive(s, now);
  const parsed = orderShape.safeParse(input);
  if (!parsed.success || !isReceiptJws(parsed.data.receipt)) return refuse('account_email_order_refused');
  const order = parsed.data as unknown as AccountEmailOrder;
  const { member, from } = checkAccountEmailBody(s, order.body);
  requireResident(s, member);
  if (order.operation !== accountEmailOperation(s, member, order.receipt) || from > now + 5 || now - from >= MAILBOX_EVIDENCE_SECONDS) return refuse('account_email_order_refused');
  const credentialDigest = credentialDigestOf(order.body);
  return {
    order, member, from, credentialDigest,
    signingDigest: accountProofDigest(accountProofTypedData('ApCredentialV1', order.body, { signer: s.issuerDid, agreementDigest: s.agreement.digest }, s.custodyEpoch)),
    step: { credentialDigest, credentialTypeDigest: s.definitionDigest, policyDigest: s.policyDigest, issuerKeyId: s.issuerKeyId, audience: s.audience, ruleId: ACCOUNT_EMAIL_RULE },
  };
}

/** The estate's own mailbox rule (`mailbox-challenge-v1`), unchanged, over this layer's verifier and single-use ledger. */
export async function checkMailbox(s: AccountEmailSettings, c: CheckedOrder, mailbox: EstateEvidencePorts['mailbox'], now: number): Promise<void> {
  const yes = await ESTATE_CREDENTIAL_TYPES.email.evidence({ estate: s.estate, chainId: s.chainId, member: c.member, operation: c.order.operation, observedAt: c.from,
    evidence: { kind: 'mailbox-challenge', receipt: c.order.receipt } }, { now: () => now, ...(mailbox ? { mailbox } : {}) });
  if (yes !== true) refuse('account_email_mailbox_refused');
}

/** The two wires, offline: S2 is the installed one, and the child is approver key A's own, for this credential, now. */
export async function checkAccountEmailRelease(s: AccountEmailSettings, input: unknown, now: number): Promise<CheckedOrder & { mandate: Delegation; standing: Delegation; mandateRef: Hex; until: number }> {
  const parsed = releaseShape.safeParse(input);
  if (!parsed.success) return refuse('account_email_release_refused');
  const checked = checkAccountEmailOrder(s, parsed.data.order, now);
  const mandate = parsed.data.mandate as Delegation, standing = parsed.data.standing as Delegation;
  const hash = (d: Delegation) => hashDelegation(d, s.chainId, s.delegationManager);
  const mandateRef = hash(mandate);
  if (hash(standing) !== s.standingHash || mandate.authority !== s.standingHash || mandate.delegator !== s.approver || mandate.delegate !== s.actor) return refuse('account_email_release_refused');
  const signedBy = await recoverAddress({ hash: mandateRef, signature: mandate.signature }).catch(() => null);
  const m = readMandate(mandate, ISSUANCE_RAR_TYPE, s.enforcers, DEFAULT_SUBSET_HANDLERS);
  if (signedBy?.toLowerCase() !== s.approver || !m || m.intentDigest !== intentDigest(issuanceIntent(checked.step)) || m.validAfter === undefined || m.validAfter < 1 ||
      now < m.validAfter || now >= m.validUntil || m.validUntil - m.validAfter > ISSUANCE_MANDATE_MAX_SECONDS) return refuse('account_email_release_refused');
  return { ...checked, mandate, standing, mandateRef, until: Math.min(m.validUntil, s.validUntil, s.residents.until) };
}

/** A credential this path issued: exact contents, and signed by the pinned custodian. Says nothing about S2 being live. */
export async function checkIssuedCredential(s: AccountEmailSettings, input: unknown): Promise<{ credential: AccountEmailCredential; member: Address; from: number }> {
  if (accountObjectFault('ApCredentialV1', input)) return refuse('account_email_credential_refused');
  const credential = input as AccountEmailCredential;
  const { proof, ...body } = credential;
  const { member, from } = checkAccountEmailBody(s, body as AccountCredentialBody);
  const digest = accountProofDigest(accountProofTypedData('ApCredentialV1', body as AccountCredentialBody, { signer: s.issuerDid, agreementDigest: s.agreement.digest }, s.custodyEpoch));
  const by = await recoverAddress({ hash: digest, signature: proof.proofValue }).catch(() => null);
  if (by?.toLowerCase() !== s.custodian || proof.custodyEpoch !== s.custodyEpoch) return refuse('account_email_credential_refused');
  return { credential, member, from };
}
