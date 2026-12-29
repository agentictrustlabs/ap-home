// Spec 470 §5. The member's own agent independently decides what may enter its private vault.
// The issuer supplies only canonical credential bytes and the protected standing opening.
import {
  accountDigest, decodeAccountObject, verifyAccountCredential,
  type AccountBlock, type AccountCredentialDecision, type AccountExchangePorts,
} from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import type { OrganizationMemberIssuer } from './organization-member-issue.js';
import { membershipAddress, membershipDigest, membershipProfile, membershipScope } from './organization-member-profile.js';

type Holder = Pick<OrganizationMemberIssuer, 'verifyForHolder' | 'receiveOnce'>;
type Request = Parameters<Holder['verifyForHolder']>[0];
type Delivery = Parameters<Holder['verifyForHolder']>[1];
type Salt = NonNullable<Parameters<typeof verifyAccountCredential>[0]['anchorSalt']>;
type Anchor = AccountExchangePorts['issuanceAnchor'];
type Status = AccountExchangePorts['status'];

const seconds = z.int().nonnegative();
const pins = {
  profile: membershipProfile, requestDigest: membershipDigest, agreementDigest: membershipDigest,
  definitionDigest: membershipDigest, policyDigest: membershipDigest,
};
const requestSchema = z.strictObject({ ...pins, consentDigest: membershipDigest, issuer: z.string(), subject: z.string(), freshUntil: seconds });
const deliverySchema = z.strictObject({
  credential: z.string().min(1).max(131072), opening: z.string().min(1).max(131072),
});
const consentSchema = z.strictObject({
  delivery: z.literal('after-publication').optional(),
  ...pins, org: membershipAddress, member: membershipAddress, chainId: z.int().positive(),
  termsContext: z.string().min(1), maxHeadAgeSeconds: seconds, maxAnchorDelaySeconds: seconds,
  validFrom: seconds, validUntil: seconds, revision: seconds, status: z.literal('active'),
});
const recordSchema = deliverySchema.extend({
  type: z.literal('ap.organization-member.v1'), profile: membershipProfile, requestDigest: membershipDigest,
});

export { consentSchema as organizationMemberConsentSchema, recordSchema as organizationMemberRecordSchema };
export type OrganizationMemberConsent = Readonly<z.infer<typeof consentSchema>>;
export type OrganizationMemberRecord = Readonly<z.infer<typeof recordSchema>>;
export interface OrganizationMemberHolderPorts {
  now(): number;
  /** Authenticated holder request with local trust pins. Return null on withdrawal or ambiguity. */
  consent(requestDigest: string): Promise<OrganizationMemberConsent | null>;
  readAccountSignature: AccountExchangePorts['accounts']['readAccountSignature'];
  issuerTrust: AccountExchangePorts['issuerTrust'];
  /** The holder's pinned private batch reader checks witness, salt, slots, cadence and finalized head. */
  standing(opening: string): Promise<{ anchorSalt: Salt } | null>;
  issuanceAnchor(opening: string, query: Parameters<Anchor>[0]): ReturnType<Anchor>;
  status(opening: string, query: Parameters<Status>[0]): ReturnType<Status>;
  /** Both calls use the private member's active grant. Only record:null is an authenticated absence. */
  read(member: string, key: string): Promise<{ owner: string; key: string; record: OrganizationMemberRecord | null } | null>;
  /** Atomic create only. Enforce grant, deadline, unchanged consent revision and one destination per request
   * in the same operation. A conflict never permits replacement. */
  create(input: {
    member: string; key: string; record: OrganizationMemberRecord;
    requestDigest: string; consentRevision: number; deadline: number;
  }): Promise<'saved' | 'conflict' | 'refused'>;
  /** Local suite adapter only. The pinned PKH suite never substitutes for an unavailable SA suite. */
  verifySa?: typeof verifyAccountCredential;
}

const checks = ['contents', 'validity', 'issuance_anchor', 'issuer_proof', 'issuer_trust', 'revocation', 'suspension'] as const;
function withheld(reason: string, result: 'invalid' | 'indeterminate' | 'unsupported_profile' = 'indeterminate'): AccountCredentialDecision {
  const outcomes = Object.fromEntries(checks.map(name => [name, { outcome: 'not_checked' }]));
  return { result, reason, checks: outcomes as AccountCredentialDecision['checks'] };
}

function blockKnown(b: AccountBlock | undefined, now: number): b is AccountBlock {
  return !!b && typeof b.number === 'bigint' && b.number >= 0n && membershipDigest.safeParse(b.hash).success &&
    Number.isSafeInteger(b.timestamp) && b.timestamp > 0 && b.timestamp <= now;
}

function sameBlock(a: AccountBlock, b: AccountBlock) {
  return a.number === b.number && a.hash === b.hash && a.timestamp === b.timestamp;
}

function active(c: OrganizationMemberConsent, now: number) {
  return Number.isSafeInteger(now) && c.validFrom <= now && now < c.validUntil;
}

function matches(c: OrganizationMemberConsent, r: Request) {
  const expected = membershipScope(c.chainId, c.org, c.member, c.profile);
  return c.org !== c.member && accountDigest(c) === r.consentDigest && c.requestDigest === r.requestDigest && c.profile === r.profile &&
    expected.subject === r.subject && expected.issuer === r.issuer && c.agreementDigest === r.agreementDigest &&
    c.policyDigest === r.policyDigest && c.definitionDigest === r.definitionDigest;
}

type Verified = {
  decision: AccountCredentialDecision;
  consent: OrganizationMemberConsent;
  deadline: number;
  key: string;
  record: OrganizationMemberRecord;
};

/** Issuance and later use require the same holder-side checks. Storage consent and
 * the issuer's short observation window are specific to the deposit operation. */
type Agreement = Pick<OrganizationMemberConsent, 'chainId' | 'org' | 'member' | 'profile' |
  'definitionDigest' | 'agreementDigest' | 'policyDigest' | 'termsContext' | 'maxHeadAgeSeconds' | 'maxAnchorDelaySeconds'>;
type Evidence = Pick<OrganizationMemberHolderPorts, 'now' | 'standing' | 'readAccountSignature' |
  'issuerTrust' | 'issuanceAnchor' | 'status'>;

export async function inspectMembershipCredential(p: Evidence, c: Agreement, delivery: Delivery,
  verify: typeof verifyAccountCredential): Promise<AccountCredentialDecision |
    { decision: AccountCredentialDecision; secured: Salt; deadline: number }> {
  const now = p.now();
  const scope = membershipScope(c.chainId, c.org, c.member, c.profile);
  const { credential, opening } = delivery;
  const vc = decodeAccountObject(credential);
  const claims = z.strictObject({
    id: z.literal(scope.subject), organization: z.literal(scope.organization), member: z.literal(true),
  });
  if (!vc || vc.issuer !== scope.issuer || !claims.safeParse(vc.credentialSubject).success ||
      vc.definitionDigest !== c.definitionDigest || vc.policyDigest !== c.policyDigest || vc.agreementDigest !== c.agreementDigest ||
      typeof vc.validFrom !== 'string' || typeof vc.validUntil !== 'string') return withheld('membership_claim_mismatch', 'invalid');
  const until = Date.parse(vc.validUntil) / 1000, from = Date.parse(vc.validFrom) / 1000;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || now < from || now >= until) {
    return withheld('membership_validity_invalid', 'invalid');
  }
  const secured = accountDigest(vc);
  const { anchorSalt } = await p.standing(opening) ?? {};
  if (!anchorSalt || !membershipDigest.safeParse(anchorSalt).success) return withheld('membership_opening_unavailable');
  const decision = await verify({
    credential: vc, issuer: scope.issuer, subject: scope.subject, anchorSalt,
    definitionDigest: c.definitionDigest as Salt,
    agreement: {
      digest: c.agreementDigest as Salt, chainId: c.chainId, termsContext: c.termsContext,
      maxHeadAgeSeconds: c.maxHeadAgeSeconds, maxAnchorDelaySeconds: c.maxAnchorDelaySeconds,
      clockSkewSeconds: 0, maxSubjectControlSeconds: 60,
      definitions: [{
        credentialType: scope.credentialType, definitionDigest: c.definitionDigest as Salt, policyDigest: c.policyDigest as Salt,
        claims: ['organization', 'member'], acceptsClaims: values => values.organization === scope.organization && values.member === true,
      }],
    },
    ports: {
      now: () => p.now(), accounts: { readAccountSignature: q => p.readAccountSignature(q) },
      issuerTrust: q => p.issuerTrust(q), issuanceAnchor: q => p.issuanceAnchor(opening, q),
      status: q => p.status(opening, q),
    },
  });
  if (decision.result !== 'valid') return decision;
  if (decision.securedDigest !== secured || checks.some(k => decision.checks[k].outcome !== 'passed')) {
    return withheld('membership_decision_incomplete');
  }
  const at = p.now();
  const a = decision.checks.issuance_anchor.block, i = decision.checks.issuer_proof.block;
  if (!blockKnown(a, at) || !blockKnown(i, at) || !sameBlock(a, i)) return withheld('membership_history_unavailable');
  // The two private pages share a publication. Never combine clear bits from different observations.
  const head = decision.checks.revocation.block, suspension = decision.checks.suspension.block;
  if (!blockKnown(head, at) || !blockKnown(suspension, at) || !sameBlock(head, suspension) ||
      head.number < a.number || head.timestamp < a.timestamp || (head.number === a.number && !sameBlock(head, a))) {
    return withheld('membership_standing_unavailable');
  }
  const deadline = Math.min(until, head.timestamp + c.maxHeadAgeSeconds + 1);
  if (at < now || at >= deadline) return withheld('membership_observation_changed');
  return { decision, secured, deadline };
}

export function organizationMemberHolder(p: OrganizationMemberHolderPorts): Holder {
  // Re-read through the member's authenticated service. Refreshing or revoking an approval mid-flight
  // invalidates this decision. A new attempt starts with the new grant and consent.
  async function stillApproved(c: OrganizationMemberConsent, deadline: number) {
    const latest = consentSchema.safeParse(await p.consent(c.requestDigest));
    const now = p.now();
    return latest.success && active(c, now) && now < deadline && accountDigest(latest.data) === accountDigest(c);
  }

  async function inspect(request: Request, delivery: Delivery): Promise<Verified | AccountCredentialDecision> {
    // Parse synchronously to detach both inputs before awaiting an untrusted transport.
    const r = requestSchema.safeParse(request);
    const d = deliverySchema.safeParse(delivery);
    if (!r.success || !d.success) return withheld('membership_delivery_invalid', 'invalid');
    const { profile, requestDigest, freshUntil } = r.data;
    const verify = profile === 'ap-account-v1' ? verifyAccountCredential : p.verifySa;
    if (!verify) return withheld('membership_profile_unavailable', 'unsupported_profile');
    const consent = consentSchema.safeParse(await p.consent(requestDigest));
    if (!consent.success) return withheld('membership_consent_unavailable');
    const c = consent.data;
    const now = p.now();
    if (!matches(c, r.data)) return withheld('membership_scope_mismatch', 'invalid');
    if (!active(c, now) || now >= freshUntil || freshUntil - now > 60) return withheld('membership_consent_expired');

    const inspected = await inspectMembershipCredential(p, c, d.data, verify);
    if (!('decision' in inspected)) return inspected;
    const { secured, decision } = inspected;
    const { credential, opening } = d.data;
    const deadline = Math.min(c.validUntil, freshUntil, inspected.deadline);
    if (p.now() < now || !await stillApproved(c, deadline)) return withheld('membership_observation_changed');
    return {
      decision, consent: c, deadline, key: `credential.received:organization:${profile}:${secured}`,
      record: Object.freeze({ type: 'ap.organization-member.v1', profile, requestDigest, credential, opening }),
    };
  }

  async function read(v: Verified) {
    const row = await p.read(v.consent.member, v.key);
    if (!row || row.owner !== v.consent.member || row.key !== v.key) return 'refused';
    if (row.record === null) return 'absent';
    const parsed = recordSchema.safeParse(row.record);
    return parsed.success && accountDigest(parsed.data) === accountDigest(v.record) ? 'same' : 'refused';
  }

  return {
    async verifyForHolder(request, delivery) {
      try {
        const v = await inspect(request, delivery);
        return 'decision' in v ? v.decision : v;
      } catch { return withheld('membership_verification_unavailable'); }
    },
    async receiveOnce(member, key, request, delivery) {
      try {
        // A successful verifyForHolder result is never a bearer token. Recheck on every attempt.
        const v = await inspect(request, delivery);
        if (!('decision' in v) || key !== v.key || member !== v.consent.member) return false;
        const prior = await read(v);
        if (prior === 'refused' || !await stillApproved(v.consent, v.deadline)) return false;
        if (prior === 'same') return true;
        const ack = await p.create({
          member, key, record: v.record, requestDigest: v.consent.requestDigest,
          consentRevision: v.consent.revision, deadline: v.deadline,
        });
        // A lost acknowledgement is retried by reading the same grant-protected record.
        if (ack !== 'saved' && ack !== 'conflict') return false;
        return (await read(v)) === 'same' && await stillApproved(v.consent, v.deadline);
      } catch { return false; }
    },
  };
}
