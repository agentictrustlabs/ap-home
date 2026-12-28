// Spec 470. The private account variant of the organization's credential.issue act.
// A message selects a request. The mandate limits the steward’s authority. The church checks membership and approves issuance.
import { subjectOfRead } from '@agenticprimitives/context';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { accountDigest, decodeAccountObject, type AccountCredentialDecision } from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { ISSUED_PREFIX, CREDENTIAL_ISSUE_CAPABILITY } from './credential-issue.js';
import { organizationRequestDigest, organizationRequestKey } from './organization-member-request.js';
import { membershipRecordKey } from './org-membership-record.js';
import type { HarnessDeps, HarnessEnv } from './harness-run.js';
import {
  membershipAddress as address, membershipDigest as digest, membershipProfile, membershipScope, withMembershipProfile,
} from './organization-member-profile.js';

const seconds = z.int().nonnegative();
const credentialTime = seconds.max(253402300799); // Last UTC second with a four-digit year.
const utc = (at: number) => new Date(at * 1000).toISOString().replace('.000Z', 'Z');
const target = { org: address, member: address, accountProfile: membershipProfile };
const input = z.union([
  z.strictObject({ ...target, requestDigest: digest }),
  z.strictObject({ ...target, credentialType: z.literal('OrganizationMember') }),
]);
export const roster = z.object({
  type: z.literal('ap.org.membership.v1'), memberAgent: address, organizationAgent: address,
  admittedAt: z.iso.datetime(), endedAt: z.undefined().optional(), status: z.literal('active').optional(),
});
export const authorization = z.strictObject({
  scopeDigest: digest, agreementDigest: digest, definitionDigest: digest, policyDigest: digest,
  approvalDigest: digest, consentDigest: digest,
  membershipEpoch: seconds, admissionDigest: digest, acceptanceDigest: digest, controlDigest: digest,
  observedAt: seconds, freshUntil: seconds, membershipUntil: seconds,
  credentialValidFrom: credentialTime, credentialValidUntil: credentialTime,
});
interface Scope extends ReturnType<typeof membershipScope> {
  steward: string;
  mandateDigest: string;
  requestDigest: string;
  admittedAt: string;
}
type Order = Readonly<Scope & z.infer<typeof authorization> & { reservation: string; bindingDigest: string }>;
// Only this projection crosses to the holder. Never forward the issuer's approval, reservation or roster references.
type HolderRequest = Pick<Order, 'profile' | 'issuer' | 'subject' | 'requestDigest' | 'consentDigest' | 'freshUntil' |
  'agreementDigest' | 'definitionDigest' | 'policyDigest'>;
type Delivery = Readonly<{
  credential: string;  // Original canonical secured bytes.
  opening: string;     // Protected private standing evidence.
}>;

export interface OrganizationMemberIssuer {
  now(): number;
  /** Authenticate the exact scoped request, issuer policy, mandate, active situation, admission and
   * acceptance and the steward's exact credential lifetime. Require the holder's verified one-use control proof or its receipt on the same reservation.
   * Bind the result to accountDigest(scope). A missing or ambiguous answer returns null. */
  authorize(scope: Readonly<Scope>): Promise<z.infer<typeof authorization> | null>;
  /** Atomically reserve once. Recheck the delegation and approval and the bound control receipt before signing.
   * Pin the bindingDigest on the reservation. Reject a conflict before signing and on every replay.
   * Return the original saved binding even after a restart. Never re-sign a retry. */
  issueOrResume(order: Order): Promise<(Delivery & { reservation: string; bindingDigest: string }) | 'pending' | null>;
  /** The member's independently pinned account verifier, using this exact profile and private opening. */
  verifyForHolder(request: HolderRequest, delivery: Delivery): Promise<AccountCredentialDecision>;
  /** Under the member's own grant. Atomically persist the original delivery or confirm byte equality.
   * Recheck consent and the delivery deadline before commit. */
  receiveOnce(member: string, key: string, request: HolderRequest, delivery: Delivery): Promise<boolean>;
}

const refused = (code: string) => ({ code, refused: 'The organization could not confirm delivery of the membership credential.' });
const ready = z.strictObject({ reservation: digest, bindingDigest: digest, credential: z.string().min(1).max(131072), opening: z.string().min(1).max(131072) });
const subject = z.strictObject({ id: z.string(), organization: z.string(), member: z.literal(true) });
const checks = ['contents', 'validity', 'issuance_anchor', 'issuer_proof', 'issuer_trust', 'suspension', 'revocation'] as const;

/** Called only by the harness after ordinary mandate and high-risk gates. */
export async function issueOrganizationMember(
  deps: Pick<HarnessDeps, 'organizationMemberIssuer' | 'readSubjectRecord' | 'writeSubjectRecord'>,
  env: Pick<HarnessEnv, 'CHAIN_ID' | 'DELEGATION_MANAGER'>,
  wire: Delegation, person: string | undefined, args: Record<string, unknown>, stepRef: string,
) {
  const p = deps.organizationMemberIssuer;
  if (!p || !deps.readSubjectRecord || !deps.writeSubjectRecord) return refused('account_issue_unconfigured');
  const parsed = input.safeParse(withMembershipProfile(args));
  const steward = address.safeParse(person);
  const chainId = Number(env.CHAIN_ID);
  if (!parsed.success || !steward.success || !Number.isSafeInteger(chainId) || chainId <= 0 ||
      !address.safeParse(env.DELEGATION_MANAGER).success) return refused('account_request_invalid');
  const { org, member, accountProfile: profile } = parsed.data;
  if (org !== wire.delegator.toLowerCase() || org === member || org === steward.data) return refused('account_authority_refused');
  const gate = subjectOfRead(args, wire.delegator, steward.data as `0x${string}`,
    { arg: 'org', noun: 'organization', toolId: CREDENTIAL_ISSUE_CAPABILITY, stepRef, selfKind: 'org' });
  if ('refused' in gate) return refused('account_authority_refused');

  try {
    const requestDigest = 'requestDigest' in parsed.data ? parsed.data.requestDigest : organizationRequestDigest(
      await deps.readSubjectRecord(org, organizationRequestKey(profile, member)), org, member, profile);
    if (!requestDigest) return refused('account_request_unconfirmed');
    const r = roster.safeParse(await deps.readSubjectRecord(org, membershipRecordKey(member)));
    if (!r.success || r.data.organizationAgent !== org || r.data.memberAgent !== member) return refused('membership_unconfirmed');
    const identity = membershipScope(chainId, org, member, profile);
    const { organization } = identity;
    const scope: Readonly<Scope> = Object.freeze({
      ...identity, steward: steward.data,
      mandateDigest: hashDelegation(wire, chainId, env.DELEGATION_MANAGER as `0x${string}`),
      requestDigest, admittedAt: r.data.admittedAt,
    });
    const a = authorization.safeParse(await p.authorize(scope));
    if (!a.success || a.data.scopeDigest !== accountDigest(scope)) return refused('account_approval_refused');
    const { membershipEpoch, observedAt, freshUntil, membershipUntil, credentialValidFrom, credentialValidUntil } = a.data;
    const admittedAt = Date.parse(scope.admittedAt);
    if (!Number.isFinite(admittedAt) || credentialValidFrom * 1000 < admittedAt ||
        credentialValidFrom >= credentialValidUntil || credentialValidUntil > membershipUntil) return refused('account_lifetime_refused');
    const deadline = Math.min(freshUntil, credentialValidUntil);
    const current = (now: number) => Number.isSafeInteger(now) && observedAt <= now && credentialValidFrom <= now && now < deadline;
    if (!current(p.now()) || freshUntil - observedAt > 60 || admittedAt > observedAt * 1000) {
      return refused('account_approval_stale');
    }
    // A new request, mandate or deployment cannot change the reservation for the same membership.
    const reservation = accountDigest({ organization, member, membershipEpoch, profile, type: scope.credentialType });
    // A fresh read may move the observation window. Each decision must still match.
    const { observedAt: _observedAt, freshUntil: _freshUntil, ...evidence } = a.data;
    const bindingDigest = accountDigest({ reservation, evidence });
    const order: Order = Object.freeze({ ...scope, ...a.data, reservation, bindingDigest });
    const result = await p.issueOrResume(order);
    if (result === 'pending') return { pending: true, answer: 'The membership credential is awaiting private confirmation.' };
    return await finishOrganizationMember(order, result, org, member, p, deps.writeSubjectRecord);
  } catch {
    // Do not surface vault paths, protected evidence or transport errors to a steward or model.
    return refused('account_issue_unavailable');
  }
}

/** The same holder checks, church receipt and private deposit for both delivery paths.
 * No signing or reservation methods are available to this step. */
export async function finishOrganizationMember(
  order: Order, result: unknown, org: string, member: string,
  p: Pick<OrganizationMemberIssuer, 'now' | 'verifyForHolder' | 'receiveOnce'>,
  writeSubjectRecord: (owner: string, key: string, record: unknown, operation: string) => Promise<{ ok: boolean }>,
  stillApproved?: () => Promise<boolean>,
) {
  const { profile, organization, reservation, bindingDigest, requestDigest, observedAt,
    credentialValidFrom, credentialValidUntil } = order;
  const deadline = Math.min(order.freshUntil, credentialValidUntil);
  const current = (t: number) => Number.isSafeInteger(t) && observedAt <= t && credentialValidFrom <= t && t < deadline;
  const pack = ready.safeParse(result);
  if (!pack.success || pack.data.reservation !== reservation || pack.data.bindingDigest !== bindingDigest) return refused('account_issue_refused');
  const delivery: Delivery = Object.freeze({ credential: pack.data.credential, opening: pack.data.opening });
  const vc = decodeAccountObject(delivery.credential);
  const claims = subject.safeParse(vc?.credentialSubject);
  if (!vc || !claims.success || claims.data.organization !== organization || claims.data.id !== order.subject ||
      !Array.isArray(vc.type) || vc.type.length !== 2 || vc.type[0] !== 'VerifiableCredential' || vc.type[1] !== order.credentialType ||
      vc.issuer !== order.issuer || vc.agreementDigest !== order.agreementDigest || vc.policyDigest !== order.policyDigest ||
      vc.definitionDigest !== order.definitionDigest || vc.validFrom !== utc(credentialValidFrom) ||
      vc.validUntil !== utc(credentialValidUntil)) {
    return refused('account_credential_mismatch');
  }
  if (!current(p.now())) return refused('account_approval_stale');
  const request: HolderRequest = Object.freeze({
    profile, issuer: order.issuer, subject: order.subject, requestDigest, consentDigest: order.consentDigest, freshUntil: deadline,
    agreementDigest: order.agreementDigest, definitionDigest: order.definitionDigest, policyDigest: order.policyDigest,
  });
  const verified = await p.verifyForHolder(request, delivery);
  if (stillApproved && verified.result === 'indeterminate') return refused('account_verification_unavailable');
  const secured = accountDigest(vc);
  if (verified.result !== 'valid' || verified.securedDigest !== secured ||
      !checks.every(k => verified.checks[k].outcome === 'passed')) return refused('account_verification_failed');
  if ((stillApproved && !await stillApproved()) || !current(p.now())) return refused('account_approval_stale');
  const receipt = await writeSubjectRecord(org, ISSUED_PREFIX + secured, {
    type: 'ap.issuance.v1', digest: secured, credentialType: order.credentialType, issuer: order.issuer, profile,
    issuedTo: member, issuedAt: vc.validFrom, reservation,
  }, reservation);
  if (receipt.ok !== true) return refused('account_receipt_refused');
  const key = `credential.received:organization:${profile}:${secured}`;
  if (stillApproved && !await stillApproved()) return refused('account_approval_stale');
  if (!current(p.now()) || await p.receiveOnce(member, key, request, delivery) !== true) return refused('account_delivery_refused');
  return { issued: true, delivered: true, answer: 'The organization delivered the verified membership credential to the member’s vault.' };
}
