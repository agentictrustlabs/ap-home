// Spec 470. Private organization service. No public RPCs, signing keys or member records in the SQL index.
import { z } from 'zod';
import { allocateStatusListIndex, MIN_STATUS_LIST_ENTRIES } from '@agenticprimitives/verifiable-credentials';
import {
  accountDigest, decodeAccountObject, parseDidPkhEip155,
} from '@agenticprimitives/verifiable-credentials/account';
import { CREDENTIAL_ISSUE_CAPABILITY } from './credential-issue.js';
import { verifyMembershipControl, membershipWrapper, type MembershipBoundHolderReader } from './organization-member-bound.js';
import { membershipRecordKey } from './org-membership-record.js';
import { organizationMemberConsentSchema } from './organization-member-holder.js';
import { authorization, roster } from './organization-member-issue.js';
import { membershipDeliveryJobSchema, type MembershipDeliveryJob } from './organization-member-outbox.js';
import { membershipAddress, membershipDigest, membershipScope } from './organization-member-profile.js';
import {
  agreement, membership, observation, pilot, type MemberHolder, type OrganizationMemberAuthority,
} from './organization-member-providers.js';
import { organizationRequestDigest, organizationRequestKey } from './organization-member-request.js';
import type { MembershipSql } from './organization-member-sql.js';

type Scope = Parameters<OrganizationMemberAuthority['observe']>[0];
export type MembershipOrder = Parameters<OrganizationMemberAuthority['reserve']>[0];
export type MembershipDeliveryRef = MembershipDeliveryJob;
export interface MembershipReservation {
  reservation: string;
  bindingDigest: string;
  freshUntil: number;
  slots: { revocation: number; suspension: number };
}

const seconds = z.int().nonnegative();
const address = z.string().regex(/^0x[0-9a-f]{40}$/).pipe(membershipAddress);
const scopeSchema = z.strictObject({
  profile: z.literal('ap-account-v1'), credentialType: z.literal('OrganizationMember'),
  organization: z.string().max(128), issuer: z.string().max(128), subject: z.string().max(128),
  steward: address, requestDigest: membershipDigest, mandateDigest: membershipDigest, admittedAt: z.iso.datetime(),
});
export { scopeSchema as membershipApprovalScopeSchema };
const orderSchema = scopeSchema.extend({
  ...authorization.shape, reservation: membershipDigest, bindingDigest: membershipDigest,
});
const window = { observedAt: seconds, freshUntil: seconds };
const standing = z.strictObject({ ...window, organization: z.string(), subject: z.string(), situation: membership });
const mandate = z.strictObject({
  ...window, capability: z.literal(CREDENTIAL_ISSUE_CAPABILITY), organization: z.string(), steward: address,
  scopeDigest: membershipDigest, mandateDigest: membershipDigest,
});
const publication = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('reserved') }), z.strictObject({ state: z.literal('signed') }),
  z.strictObject({ state: z.literal('published'), credential: z.string().min(1).max(131072), opening: z.string().min(1).max(131072) }),
]);

/** Every reader is independently authenticated by the private service deployment. Read fresh,
 * under the source owner's grant, including validity, revocation and signature checks at source.
 * A null or failed read is never evidence of consent, approval or an absent reservation. */
export interface OrganizationMemberAuthorityPorts {
  pilot: string;
  boundHolder?: MembershipBoundHolderReader;
  ledger: MembershipSql;
  now(): number;
  readRecord(org: string, key: string): Promise<unknown>;
  /** Check both decisions in the current organization membership situation. */
  readSituation(scope: Scope): Promise<z.input<typeof standing> | null>;
  /** Verify the steward's signed approval for the complete scope and exact lifetime. */
  readApproval(scope: Scope): Promise<z.input<typeof observation.shape.approval> | null>;
  /** Check the current mandate, capability, high-risk approval and revocation at the source. */
  readMandate(scope: Scope): Promise<z.input<typeof mandate> | null>;
  /** Require the holder's independent view of the identical epoch and both decision digests. */
  consent(requestDigest: string, situationDigest: string): ReturnType<MemberHolder['consent']>;
  /** Private holder confirmation of the exact challenge covered by the signed receipt. */
  confirmControl?(scopeDigest: string, requestDigest: string, consentDigest: string, challengeDigest: string): Promise<boolean>;
  readControl(scope: Scope): ReturnType<OrganizationMemberAuthority['control']>;
  readAccountSignature: OrganizationMemberAuthority['readAccountSignature'];
  /** Recover the exact original order from the issuer's protected signed artifact. */
  deliveryOrder?(ref: MembershipDeliveryRef): Promise<MembershipOrder | null>;
  /** Resolve the protected signed artifact by BOTH reservation and binding. */
  publication(order: MembershipOrder): Promise<z.input<typeof publication> | null>;
}

function scopeOf(order: MembershipOrder): Scope {
  const { profile, credentialType, organization, issuer, subject, steward, requestDigest, mandateDigest, admittedAt } = order;
  return Object.freeze({ profile, credentialType, organization, issuer, subject, steward, requestDigest, mandateDigest, admittedAt });
}

function subjectAddress(scope: Scope, chainId: number, org: string) {
  const who = parseDidPkhEip155(scope.subject)?.address;
  if (!who || !address.safeParse(who).success || who === org || scope.steward === org) return null;
  const pinned = membershipScope(chainId, org, who, 'ap-account-v1');
  return pinned.subject === scope.subject && pinned.issuer === scope.issuer && pinned.organization === scope.organization
    ? who : null;
}

function current(w: { observedAt: number; freshUntil: number }, t: number) {
  return Number.isSafeInteger(t) && w.observedAt <= t && t < w.freshUntil && w.freshUntil - w.observedAt <= 60;
}

/** Mechanical checks only. Issuance still requires independent checks and an atomic reservation. */
export function parseMembershipOrder(value: unknown, chainId: number, org: string, now: number): MembershipOrder | null {
  const parsed = orderSchema.safeParse(value);
  if (!parsed.success || !Number.isSafeInteger(chainId) || chainId <= 0 || !address.safeParse(org).success) return null;
  const order = parsed.data;
  const member = subjectAddress(order, chainId, org);
  const { organization, membershipEpoch, credentialType, profile, credentialValidFrom, credentialValidUntil } = order;
  if (!member || !current(order, now) || order.scopeDigest !== accountDigest(scopeOf(order)) ||
      Date.parse(order.admittedAt) > Math.min(order.observedAt, credentialValidFrom) * 1000 ||
      credentialValidFrom > now || now >= credentialValidUntil || credentialValidUntil > order.membershipUntil) return null;
  const reservation = accountDigest({ organization, member, membershipEpoch, profile, type: credentialType });
  const { observedAt, freshUntil, ...evidence } = authorization.strip().parse(order);
  if (reservation !== order.reservation || accountDigest({ reservation, evidence }) !== order.bindingDigest) return null;
  return Object.freeze(order);
}

/** Inspect the original observation window only for consistency. This never renews it or
 * establishes current approval. A source observation can predate the credential's start. */
export function parseStoredMembershipOrder(value: unknown, chainId: number, org: string): MembershipOrder | null {
  const parsed = orderSchema.safeParse(value);
  if (!parsed.success) return null;
  const { observedAt, credentialValidFrom } = parsed.data;
  return parseMembershipOrder(parsed.data, chainId, org, Math.max(observedAt, credentialValidFrom));
}

export function createOrganizationMemberAuthority(p: OrganizationMemberAuthorityPorts) {
  const s = pilot.parse(JSON.parse(p.pilot));
  if (s.validFrom >= s.validUntil ||
      (s.boundHolder && (typeof p.boundHolder?.readBoundHolderSignature !== 'function' ||
        typeof p.confirmControl !== 'function')) ||
      [p.now, p.readSituation, p.readRecord, p.readApproval, p.readMandate, p.readControl, p.consent,
        p.readAccountSignature, p.publication].some(f => typeof f !== 'function')) throw Error('membership_authority_unconfigured');
  const db = p.ledger;
  const org = s.org;
  const live = (t: number) => Number.isSafeInteger(t) && s.validFrom <= t && t < s.validUntil;
  const participant = (member: string) => s.participants.includes(accountDigest(membershipScope(s.chainId, org, member, s.profile)));
  const parse = (order: unknown) => parseMembershipOrder(order, s.chainId, org, p.now());

  // A nonce can only be consumed by a successful INSERT of its reservation. Independently
  // randomized indices on separate purpose pages survive every retry and cold start.
  db.exec(`CREATE TABLE IF NOT EXISTS membership_reservations (
    reservation TEXT PRIMARY KEY, binding TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE,
    revocation INTEGER NOT NULL UNIQUE, suspension INTEGER NOT NULL UNIQUE, receipt TEXT NOT NULL
  ) STRICT`);
  db.exec('CREATE TABLE IF NOT EXISTS membership_withdrawals (scope TEXT PRIMARY KEY) STRICT');
  const withdrawn = (scope: string) =>
    db.exec('SELECT 1 FROM membership_withdrawals WHERE scope = ?', scope).length !== 0;
  function withdraw(scopeDigest: string) {
    db.exec('INSERT INTO membership_withdrawals (scope) VALUES (?) ON CONFLICT DO NOTHING', membershipDigest.parse(scopeDigest));
  }
  function stored(order: Pick<MembershipOrder, 'reservation'>) {
    return db.exec('SELECT binding, nonce, revocation, suspension, receipt FROM membership_reservations WHERE reservation = ?', order.reservation)[0];
  }
  const index = z.int().min(0).lt(MIN_STATUS_LIST_ENTRIES);
  const storedReceipt = z.strictObject({
    binding: membershipDigest, nonce: membershipDigest, revocation: index, suspension: index, receipt: membershipDigest,
  });

  async function evidence(scope: Scope) {
    const member = subjectAddress(scope, s.chainId, org);
    const scopeDigest = accountDigest(scope);
    const began = p.now();
    if (!member || !live(began) || !participant(member) || withdrawn(scopeDigest)) return null;
    const fact = standing.safeParse(await p.readSituation(scope));
    if (!fact.success || fact.data.organization !== scope.organization || fact.data.subject !== scope.subject ||
        !current(fact.data, p.now())) return null;
    const [record, request, release, permission, consent] = await Promise.all([
      p.readRecord(org, membershipRecordKey(member)),
      p.readRecord(org, organizationRequestKey(s.profile, member)),
      p.readApproval(scope), p.readMandate(scope), p.consent(scope.requestDigest, accountDigest(fact.data.situation)),
    ]);
    const note = roster.safeParse(record);
    const approval = observation.shape.approval.safeParse(release);
    const wire = mandate.safeParse(permission);
    const given = organizationMemberConsentSchema.safeParse(consent);
    const t = p.now();
    if (!note.success || !approval.success || !wire.success || !given.success ||
        !live(t) || t < began || withdrawn(scopeDigest) || !current(fact.data, t) || !current(wire.data, t) ||
        note.data.organizationAgent !== org || note.data.memberAgent !== member || note.data.admittedAt !== scope.admittedAt ||
        organizationRequestDigest(request, org, member, s.profile) !== scope.requestDigest ||
        wire.data.organization !== scope.organization || wire.data.steward !== scope.steward ||
        wire.data.scopeDigest !== scopeDigest || wire.data.mandateDigest !== scope.mandateDigest) return null;
    const a = approval.data, m = fact.data.situation, c = given.data;
    if (a.scopeDigest !== scopeDigest || m.admittedAt !== scope.admittedAt || m.admissionDigest === m.acceptanceDigest ||
        Date.parse(m.admittedAt) > Math.min(a.credentialValidFrom, fact.data.observedAt) * 1000 ||
        Object.entries(m).some(([key, value]) => a[key as keyof typeof m] !== value) ||
        a.credentialValidFrom < a.validFrom || a.credentialValidFrom > t || a.credentialValidUntil > m.membershipUntil || a.validFrom > t ||
        c.validFrom > t || c.member !== member || c.org !== org || c.profile !== s.profile ||
        c.requestDigest !== scope.requestDigest || c.chainId !== s.chainId || c.termsContext !== s.termsContext ||
        c.maxHeadAgeSeconds !== s.maxHeadAgeSeconds || c.maxAnchorDelaySeconds !== s.maxAnchorDelaySeconds ||
        [c, a].some(x => x.definitionDigest !== s.definitionDigest || x.policyDigest !== s.policyDigest ||
          x.agreementDigest !== s.agreementDigest)) return null;
    const observedAt = Math.min(began, fact.data.observedAt, wire.data.observedAt);
    const freshUntil = Math.min(s.validUntil, fact.data.freshUntil, wire.data.freshUntil, c.validUntil,
      a.validUntil, a.credentialValidUntil, observedAt + 60);
    if (t >= freshUntil) return null;
    return { observation: { scopeDigest, observedAt, freshUntil, situation: m, approval: a },
      approvalDigest: accountDigest(a), consentDigest: accountDigest(c),
      deliverAfterPublication: a.delivery === 'after-publication' && c.delivery === 'after-publication' };
  }

  async function matchingEvidence(order: MembershipOrder) {
    const liveEvidence = await evidence(scopeOf(order));
    if (!liveEvidence || liveEvidence.approvalDigest !== order.approvalDigest ||
        liveEvidence.consentDigest !== order.consentDigest) return null;
    const { approval } = liveEvidence.observation;
    // The binding digest alone cannot prove that its individual fields match the source decisions.
    const fields = ['credentialValidFrom', 'credentialValidUntil', 'membershipEpoch', 'membershipUntil',
      'admissionDigest', 'acceptanceDigest', 'controlDigest', 'agreementDigest', 'policyDigest', 'definitionDigest'] as const;
    if (fields.some(k => approval[k] !== order[k])) return null;
    return liveEvidence;
  }

  async function validate(order: MembershipOrder) {
    const liveEvidence = await matchingEvidence(order);
    if (!liveEvidence) return null;
    const deadline = Math.min(liveEvidence.observation.freshUntil, order.freshUntil);
    const t = p.now();
    return current(order, t) && t < deadline ? deadline : null;
  }

  function reservationReceipt(order: MembershipDeliveryRef) {
    const row = storedReceipt.safeParse(stored(order));
    if (!row.success || row.data.binding !== order.bindingDigest) return null;
    const { receipt, ...fields } = row.data;
    if (receipt !== accountDigest({ reservation: order.reservation, ...fields })) return null;
    return row.data;
  }

  async function revalidate(input: MembershipOrder): Promise<MembershipReservation | null> {
    const order = parse(input);
    if (!order) return null;
    const freshUntil = await validate(order);
    if (!freshUntil || withdrawn(order.scopeDigest) || p.now() >= freshUntil) return null;
    const row = reservationReceipt(order);
    if (!row) return null;
    return { reservation: order.reservation, bindingDigest: order.bindingDigest, freshUntil,
      slots: { revocation: row.revocation, suspension: row.suspension } };
  }

  // Only a private station holding the signed artifact calls this at sealing.
  // A fresh observation can permit publication of an existing commitment.
  // Never return the refreshed order or permit another signature or delivery.
  async function currentPublication(input: MembershipOrder): Promise<boolean> {
    try {
      const order = parseStoredMembershipOrder(input, s.chainId, org);
      const t = p.now();
      if (!order || !live(t) || order.observedAt > t || order.credentialValidFrom > t ||
          order.credentialValidUntil <= t || order.agreementDigest !== s.agreementDigest) return false;
      const receipt = reservationReceipt(order);
      if (!receipt || withdrawn(order.scopeDigest)) return false;
      const checked = await matchingEvidence(order);
      if (!checked) return false;
      const { observedAt, freshUntil } = checked.observation;
      return !!parse({ ...order, observedAt, freshUntil }) && !withdrawn(order.scopeDigest) &&
        reservationReceipt(order)?.receipt === receipt.receipt;
    } catch { return false; }
  }

  // Private delivery only. The reference never permits signing, consuming another challenge
  // or changing the original decision. Unavailable services throw so the caller can retry.
  async function checkDelivery(input: MembershipDeliveryRef) {
    const parsed = membershipDeliveryJobSchema.safeParse(input);
    if (!parsed.success || !p.deliveryOrder || !live(p.now()) || parsed.data.agreementDigest !== s.agreementDigest) return null;
    const ref = Object.freeze(parsed.data);
    const receipt = reservationReceipt(ref);
    if (!receipt) return null;
    const original = parseStoredMembershipOrder(await p.deliveryOrder(ref), s.chainId, org);
    const now = p.now();
    if (!original || original.reservation !== ref.reservation || original.bindingDigest !== ref.bindingDigest ||
        original.agreementDigest !== ref.agreementDigest || original.observedAt > now ||
        original.credentialValidFrom > now || original.credentialValidUntil <= now) return null;
    const checks = await matchingEvidence(original);
    if (!checks?.deliverAfterPublication) return null;
    const { observedAt, freshUntil } = checks.observation;
    const order = parse({ ...original, observedAt, freshUntil });
    if (!order || withdrawn(order.scopeDigest) || reservationReceipt(ref)?.receipt !== receipt.receipt) return null;
    return { order, receipt: receipt.receipt };
  }

  // Recheck both decisions before each write without opening the credential again.
  async function currentDelivery(input: MembershipDeliveryRef) {
    return !!await checkDelivery(input);
  }

  async function refreshDelivery(input: MembershipDeliveryRef): Promise<{
    order: MembershipOrder; credential: string; opening: string;
  } | null> {
    const checked = await checkDelivery(input);
    if (!checked) return null;
    const { order, receipt } = checked;
    const result = publication.safeParse(await p.publication(order));
    if (!result.success || result.data.state !== 'published' || !current(order, p.now()) ||
        withdrawn(order.scopeDigest) || reservationReceipt(order)?.receipt !== receipt) return null;
    return { order, credential: result.data.credential, opening: result.data.opening };
  }

  const reader: OrganizationMemberAuthority['readAccountSignature'] = async q => {
    if (s.boundHolder || !live(p.now()) || q.chainId !== s.chainId || q.at !== 'head' || !participant(q.address))
      return { kind: 'unread', reason: 'outside_approved_scope' };
    const answer = await p.readAccountSignature(q);
    const now = p.now();
    if (!live(now) || (answer.kind !== 'unread' && (answer.block.number < 0n ||
        !membershipDigest.safeParse(answer.block.hash).success || answer.block.timestamp > now ||
        now - answer.block.timestamp > s.maxHeadAgeSeconds))) return { kind: 'unread', reason: 'untrusted_head' };
    return answer;
  };

  async function approvedChallenge(order: MembershipOrder, challengeDigest: string) {
    if (!s.boundHolder) return true;
    const { profile, credentialType, organization, issuer, subject } = order;
    const scope = { profile, credentialType, organization, issuer, subject };
    return await p.confirmControl?.(accountDigest(scope), order.requestDigest, order.consentDigest, challengeDigest) === true;
  }

  const control: OrganizationMemberAuthority['control'] = async input => {
    const order = parse(input);
    if (!order || stored(order)) return null;
    const deadline = await validate(order);
    if (!deadline) return null;
    const answer = await p.readControl(scopeOf(order));
    if (!answer?.challenge || withdrawn(order.scopeDigest) || p.now() >= deadline ||
        typeof answer.statement !== 'string' || answer.statement.length > 131072) return null;
    const { challenge, statement, wrapper } = answer;
    if (s.boundHolder ? !membershipWrapper.safeParse(wrapper).success : wrapper !== undefined) return null;
    const body = decodeAccountObject(statement);
    if (!body || accountDigest(body) !== order.controlDigest || challenge.subject !== order.subject ||
        challenge.issuer !== order.issuer || challenge.definitionDigest !== order.definitionDigest ||
        challenge.agreementDigest !== s.agreementDigest || challenge.expires <= p.now() ||
        !await approvedChallenge(order, accountDigest(challenge)) || p.now() >= Math.min(challenge.expires, deadline) ||
        withdrawn(order.scopeDigest)) return null;
    return { challenge: { ...challenge }, statement, ...(wrapper && { wrapper }) };
  };

  const reserve: OrganizationMemberAuthority['reserve'] = async (input, nonce) => {
    const order = parse(input);
    if (!order || !membershipDigest.safeParse(nonce).success) return 'refused';
    const answer = await control(order);
    if (!answer || answer.challenge.nonce !== nonce) return 'refused';
    const { challenge, statement } = answer;
    let verifiedAt: number | undefined;
    const decision: { value: 'reserved' | 'conflict' | 'refused' } = { value: 'refused' };
    const proof = await verifyMembershipControl(s, p.boundHolder, {
      challenge, statement, wrapper: answer.wrapper, agreement: agreement(s, order.organization),
      ports: { now: () => p.now(), accounts: { async readAccountSignature(query) {
          const answer = await reader(query);
          if (answer.kind === 'smart-agent') verifiedAt = answer.block.timestamp;
          return answer;
        } },
        async consumeChallenge(q) {
          if (q.kind !== 'subject-control' || q.nonce !== nonce || q.issuer !== order.issuer ||
              q.subject !== order.subject) return { kind: 'refused' };
          const [revocation, suspension] = await Promise.all([
            allocateStatusListIndex({ isAllocated: index =>
              db.exec('SELECT 1 FROM membership_reservations WHERE revocation = ?', index).length !== 0 }),
            allocateStatusListIndex({ isAllocated: index =>
              db.exec('SELECT 1 FROM membership_reservations WHERE suspension = ?', index).length !== 0 }),
          ]);
          const [deadline, latest, confirmed] = await Promise.all([
            validate(order), p.readControl(scopeOf(order)), approvedChallenge(order, accountDigest(challenge)),
          ]);
          if (!confirmed || !deadline || !latest?.challenge || latest.statement !== statement || latest.wrapper !== answer.wrapper ||
              accountDigest(latest.challenge) !== accountDigest(challenge)) return { kind: 'refused' };
          decision.value = db.transaction(() => {
            const t = p.now();
            if (!current(order, t) || verifiedAt === undefined || t < verifiedAt || t - verifiedAt > s.maxHeadAgeSeconds ||
                t < challenge.created || t >= Math.min(deadline, challenge.expires) ||
                withdrawn(order.scopeDigest)) return 'refused';
            const binding = order.bindingDigest, reservation = order.reservation, consumed = accountDigest({ nonce });
            const receipt = accountDigest({ reservation, binding, nonce: consumed, revocation, suspension });
            const changed = db.exec(`INSERT INTO membership_reservations
              (reservation,binding,nonce,revocation,suspension,receipt) VALUES (?,?,?,?,?,?)
              ON CONFLICT DO NOTHING RETURNING reservation`, reservation, binding, consumed, revocation, suspension, receipt);
            return changed.length === 1 ? 'reserved' : 'conflict';
          });
          return { kind: decision.value === 'reserved' ? 'consumed' : 'refused' };
        } },
    }, block => { verifiedAt = block.timestamp; });
    return proof.result === 'valid' ? decision.value : decision.value === 'conflict' ? 'conflict' : 'refused';
  };

  const authority: OrganizationMemberAuthority = {
    async observe(input) {
      const parsed = scopeSchema.safeParse(input);
      if (!parsed.success) return null;
      return (await evidence(Object.freeze(parsed.data)))?.observation ?? null;
    },
    control, reserve, readAccountSignature: reader,
    async lookup(input) {
      const order = parse(input);
      if (!order) return null;
      const { reservation, bindingDigest } = order;
      if (!stored(order)) {
        if (!await validate(order) || withdrawn(order.scopeDigest)) return null;
        if (!stored(order)) return { reservation, bindingDigest, state: 'absent' };
      }
      const receipt = await revalidate(order);
      if (!receipt) return null;
      const result = publication.safeParse(await p.publication(order));
      if (!result.success || p.now() >= receipt.freshUntil || withdrawn(order.scopeDigest)) return null;
      return { reservation, bindingDigest, ...result.data };
    },
  };
  return { authority, revalidate, withdraw, refreshDelivery, currentDelivery, currentPublication };
}
