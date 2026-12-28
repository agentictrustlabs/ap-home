// Spec 470. Raw records are private to their owners. Only a verified, scoped decision can
// enter the issuer or holder checks. Neither the session nor the roster supplies a verdict.
import { z } from 'zod';
import {
  accountDigest, accountSignatureKind, decodeAccountObject, parseDidPkhEip155,
  type AccountSignatureReader, type AccountSubjectControlBody,
} from '@agenticprimitives/verifiable-credentials/account';
import { keccak256, parseErc6492Signature, type Hex } from 'viem';
import { boundAcceptanceRelease, boundIssuerRelease, boundMembershipPlan, boundMembershipWrapper } from '@ap-home/shared/membership-exchange';
import { membershipWrapper, readBoundMembershipSignature, verifyMembershipControl, type MembershipBoundHolderReader } from './organization-member-bound.js';
import { membershipDecisionDigest, membershipParticipant as choice, reviewMembership, type MembershipReview } from '@ap-home/shared/membership-decision';
import {
  membershipApprovalScopeSchema, parseMembershipOrder,
  type MembershipOrder, type OrganizationMemberAuthorityPorts,
} from './organization-member-authority.js';
import { membershipConsentDecisionSchema, type MembershipConsentPorts } from './organization-member-consent.js';
import { membershipAddress, membershipDigest, membershipScope } from './organization-member-profile.js';
import { agreement, membership, observation, pilot } from './organization-member-providers.js';
import { memberFromKey, membershipRecordKey } from './org-membership-record.js';
import { organizationRequestKey } from './organization-member-request.js';

export { membershipDecisionDigest };
const address = z.string().regex(/^0x[0-9a-f]{40}$/).pipe(membershipAddress);
const time = z.int().nonnegative();
const digest = membershipDigest.transform(h => h as `0x${string}`);
const message = z.strictObject({
  purpose: z.enum(['admission', 'acceptance', 'consent', 'approval']), chainId: z.int().positive(),
  signer: address, custodyEpoch: time, scopeDigest: digest, agreementDigest: digest,
  decision: z.record(z.string(), z.unknown()),
});
const signed = message.extend({
  signature: z.string().refine(s => !!accountSignatureKind(s)), wrapper: membershipWrapper.optional(), releaseDigest: digest.optional(),
});
const challengeSchema = z.strictObject({
  subject: z.string(), issuer: z.string(), definitionDigest: digest, agreementDigest: digest,
  nonce: digest, created: time, expires: time,
});
const controlSchema = z.strictObject({
  challenge: challengeSchema, statement: z.string().min(1).max(131072), wrapper: membershipWrapper.optional(),
});
const privateReceipt = z.strictObject({ envelope: signed, challenge: challengeSchema.optional() });
const admission = membership.omit({ admissionDigest: true, acceptanceDigest: true });
const acceptance = admission.extend({ admissionDigest: digest });
const standing = z.strictObject({ admission: signed, acceptance: signed });
const release = observation.shape.approval;
const mandate = z.strictObject({
  capability: z.literal('credential.issue'), scopeDigest: digest, organization: z.string(), steward: address,
  mandateDigest: digest, observedAt: time, freshUntil: time,
});
const scopeSchema = membershipApprovalScopeSchema.pick({
  profile: true, credentialType: true, organization: true, issuer: true, subject: true,
});
const draftSchema = z.strictObject({
  scope: z.union([scopeSchema, membershipApprovalScopeSchema]),
  envelope: message.extend({ purpose: choice.shape.purpose }),
  challenge: challengeSchema.optional(),
});
const submitSchema = draftSchema.omit({ challenge: true }).extend({
  envelope: signed.extend({ purpose: choice.shape.purpose }), control: controlSchema.optional(), releaseDigest: digest.optional(),
});
type Scope = ReturnType<typeof membershipScope>;
type ApprovalScope = Parameters<OrganizationMemberAuthorityPorts['readApproval']>[0];
type Target = z.infer<typeof choice>;
type Draft = MembershipReview;
type Submission = z.infer<typeof submitSchema>;
type Authenticated = z.infer<typeof signed>;
type Source = Pick<OrganizationMemberAuthorityPorts,
  'readSituation' | 'readApproval' | 'readControl' | 'readRecord' | 'readMandate' | 'readAccountSignature'>;
type Holder = Pick<MembershipConsentPorts, 'readAuthorization' | 'readSituation'> &
  Required<Pick<OrganizationMemberAuthorityPorts, 'confirmControl'>>;

export type MembershipMandateInput = { org: string; member: string; steward: string; wire: unknown };
export interface MembershipDecisionService {
  bindMandate?(input: MembershipMandateInput): Promise<{ mandateDigest: string } | null>;
  draft(input: Target): Promise<Draft | null>;
  submit(input: Submission): Promise<{ accepted: true } | null>;
}

/** Each service reads the latest decisions privately from an owner-controlled source.
 * No caller can supply the current state. Empty, ended and ambiguous records are unusable. */
export interface MembershipDecisionRecords {
  situation(id: string): Promise<unknown>; // { admission, acceptance } for the current episode
  /** Direct signed envelope, or a private { envelope, challenge } receipt for the bound profile. */
  consent(id: string): Promise<unknown>;
  approval(id: string): Promise<unknown>;
  control(id: string): Promise<unknown>;
  /** The issuer creates and remembers a fresh, one-use challenge for a consent draft.
   * Re-reading the identical active draft must preserve its challenge and revision. */
  draft(target: Target): Promise<unknown>;
  /** Compare the exact current draft, episode, grant, revision and deadline inside the write.
   * Atomically accept the proof for this one decision. Issuance consumes its nonce separately. */
  commit(submission: Submission, deadline: number): Promise<{ accepted: true } | null>;
}

export interface MembershipSourcePorts {
  pilot: string;
  now(): number;
  accounts: AccountSignatureReader;
  boundHolder?: MembershipBoundHolderReader;
  records: MembershipDecisionRecords;
  bindMandate?: MembershipDecisionService['bindMandate'];
  /** The independent delegation verifier checks subject, step, high-risk obligations and
   * revocation. Never count a decision signature as a delegation or step approval. */
  readMandate: OrganizationMemberAuthorityPorts['readMandate'];
  readRecord: OrganizationMemberAuthorityPorts['readRecord'];
}

export function createMembershipSources(p: MembershipSourcePorts) {
  const s = pilot.parse(JSON.parse(p.pilot));
  if (s.boundHolder && typeof p.boundHolder?.readBoundHolderSignature !== 'function')
    throw Error('membership_bound_reader_required');
  const live = (t: number) => Number.isSafeInteger(t) && s.validFrom <= t && t < s.validUntil;
  const base = (member: string) => membershipScope(s.chainId, s.org, member, s.profile);
  function participant(member: string) {
    return live(p.now()) && address.safeParse(member).success && member !== s.org &&
      s.participants.includes(accountDigest(base(member)));
  }
  function subject(scope: Scope) {
    const who = parseDidPkhEip155(scope.subject)?.address;
    return who && participant(who) && scope.issuer === base(who).issuer && scope.subject === base(who).subject &&
      scope.organization === base(who).organization && scope.profile === s.profile && scope.credentialType === 'OrganizationMember'
      ? who : null;
  }
  function approvalSubject(scope: ApprovalScope) {
    const who = membershipApprovalScopeSchema.safeParse(scope).success && subject(scope);
    return who && scope.steward !== s.org && scope.steward !== who ? who : null;
  }
  const pins = (d: { agreementDigest: string; definitionDigest: string; policyDigest: string }) =>
    d.agreementDigest === s.agreementDigest && d.definitionDigest === s.definitionDigest && d.policyDigest === s.policyDigest;
  const authentic: AccountSignatureReader['readAccountSignature'] = async query => {
    const unread = { kind: 'unread', reason: 'outside_approved_scope' } as const;
    if (!live(p.now()) || query.chainId !== s.chainId || query.at !== 'head' ||
        !address.safeParse(query.address).success || !membershipDigest.safeParse(query.digest).success ||
        !accountSignatureKind(query.signature)) return unread;
    const answer = await p.accounts.readAccountSignature(query);
    const t = p.now();
    if (answer.kind !== 'smart-agent' || !live(t) || typeof answer.block.number !== 'bigint' ||
        answer.block.number < 0n || !membershipDigest.safeParse(answer.block.hash).success ||
        !Number.isSafeInteger(answer.block.timestamp) || answer.block.timestamp > t ||
        t - answer.block.timestamp > s.maxHeadAgeSeconds) return unread;
    return answer;
  };
  function bound(m: z.infer<typeof message>, purpose: Authenticated['purpose'], signer: string, scopeDigest: string) {
    return m.chainId === s.chainId && m.signer === signer && m.purpose === purpose &&
      m.agreementDigest === s.agreementDigest && m.scopeDigest === scopeDigest;
  }
  // The signed commitment authenticates exactly which disclosure the holder approved.
  // It never replaces the private initialization pin checked by the Layer 0 reader.
  function matchesReceipt(e: Authenticated, challenge?: AccountSubjectControlBody) {
    if (!s.boundHolder || !e.wrapper || !e.releaseDigest) return false;
    try {
      const { signature: _signature, wrapper, releaseDigest, ...envelope } = e;
      const { address: factory, data: factoryCalldata } = parseErc6492Signature(wrapper);
      if (!factory || !factoryCalldata) return false;
      const scope = base(e.signer);
      const plan = { chainId: s.chainId, address: e.signer as Hex, factory, factoryCalldata,
        initializationDigest: keccak256(factoryCalldata), baseAgreementDigest: s.boundHolder.baseAgreementDigest,
        policyDigest: s.boundHolder.policyDigest };
      if (e.purpose === 'acceptance')
        return boundAcceptanceRelease({ envelope, issuer: scope.issuer, plan }) === releaseDigest;
      const decision = authorized(e, e.scopeDigest);
      if (!decision) return false;
      // A signed withdrawal carries the old receipt and cannot create a new authorization.
      if (decision.consent.status === 'withdrawn') return true;
      if (!challenge) return false;
      const review = reviewMembership({ scope, envelope, challenge }, {
        purpose: 'consent', org: s.org, member: e.signer, signer: e.signer, chainId: s.chainId,
      }, Math.max(challenge.created, decision.consent.validFrom));
      return !!review && boundIssuerRelease({ review, plan }) === releaseDigest;
    } catch { return false; }
  }
  async function verify(e: Authenticated, challenge?: AccountSubjectControlBody) {
    if (s.boundHolder && (e.purpose === 'acceptance' || e.purpose === 'consent')) {
      if (e.custodyEpoch !== 0 || !participant(e.signer) || !e.wrapper || !matchesReceipt(e, challenge)) return null;
      const { signature, wrapper } = e;
      const member = e.signer as Hex;
      const hash = membershipDecisionDigest(e);
      const proof = await readBoundMembershipSignature(s, p.boundHolder, {
        purpose: e.purpose === 'consent' ? 'credential-consent' : 'relationship-acceptance',
        chainId: s.chainId, address: member, agreementDigest: s.agreementDigest, digest: hash,
        innerSignature: signature as Hex, wrapper,
      }, p.now);
      return proof ? { hash, until: proof.block.timestamp + s.maxHeadAgeSeconds + 1 } : null;
    }
    if (e.wrapper !== undefined || Object.hasOwn(e, 'releaseDigest')) return null;
    const hash = membershipDecisionDigest(e);
    const proof = await authentic({ chainId: s.chainId, address: e.signer as `0x${string}`, digest: hash,
      signature: e.signature as `0x${string}`, at: 'head' });
    return proof.kind === 'smart-agent' && proof.signatureValid === true && proof.custodyEpoch === e.custodyEpoch
      ? { hash, until: proof.block.timestamp + s.maxHeadAgeSeconds + 1 } : null;
  }

  const readSituation: Holder['readSituation'] = async scope => {
    const who = scopeSchema.safeParse(scope).success && subject(scope);
    if (!who) return null;
    const observedAt = p.now(), scopeDigest = accountDigest(scope);
    const pair = standing.safeParse(await p.records.situation(scopeDigest));
    if (!pair.success) return null;
    const { admission: admitted, acceptance: accepted } = pair.data;
    const fact = admission.safeParse(admitted.decision), response = acceptance.safeParse(accepted.decision);
    if (!fact.success || !response.success || admitted.wrapper !== undefined || Object.hasOwn(admitted, 'releaseDigest') ||
        !bound(admitted, 'admission', s.org, scopeDigest) ||
        !bound(accepted, 'acceptance', who, scopeDigest) || Date.parse(fact.data.admittedAt) > observedAt * 1000 ||
        fact.data.membershipUntil <= observedAt ||
        accountDigest({ ...fact.data, admissionDigest: membershipDecisionDigest(admitted) }) !== accountDigest(response.data)) return null;
    const [church, member] = await Promise.all([verify(admitted), verify(accepted)]);
    if (!church || !member || church.hash === member.hash) return null;
    const freshUntil = Math.min(s.validUntil, observedAt + 60, church.until, member.until, fact.data.membershipUntil);
    const t = p.now();
    return live(t) && observedAt <= t && t < freshUntil ? { scopeDigest, observedAt, freshUntil,
      situation: { ...fact.data, admissionDigest: church.hash, acceptanceDigest: member.hash } } : null;
  };

  const readMandate: Source['readMandate'] = async scope => {
    if (!approvalSubject(scope)) return null;
    const result = mandate.safeParse(await p.readMandate(scope));
    if (!result.success) return null;
    const m = result.data, t = p.now();
    return live(t) && m.observedAt <= t && t < m.freshUntil && m.freshUntil - m.observedAt <= 60 &&
      m.steward === scope.steward && m.organization === scope.organization &&
      m.scopeDigest === accountDigest(scope) && m.mandateDigest === scope.mandateDigest ? m : null;
  };
  const readApproval: Source['readApproval'] = async scope => {
    if (!approvalSubject(scope)) return null;
    const id = accountDigest(scope);
    const result = signed.safeParse(await p.records.approval(id));
    if (!result.success || !bound(result.data, 'approval', scope.steward, id)) return null;
    const a = release.safeParse(result.data.decision);
    if (!a.success || accountDigest(a.data) !== accountDigest(result.data.decision) ||
        !pins(a.data) || a.data.scopeDigest !== id || a.data.admittedAt !== scope.admittedAt ||
        !await verify(result.data)) return null;
    const t = p.now();
    return live(t) && approved(a.data, t) ? a.data : null;
  };
  function approved(a: z.input<typeof release>, t: number) {
    return Date.parse(a.admittedAt) <= a.credentialValidFrom * 1000 &&
      a.validFrom <= a.credentialValidFrom && a.credentialValidFrom <= t && t < a.validUntil &&
      t < a.credentialValidUntil && a.credentialValidUntil <= a.membershipUntil;
  }
  function authorized(e: z.infer<typeof message>, id: string) {
    const result = membershipConsentDecisionSchema.safeParse(e.decision);
    if (!result.success || accountDigest(result.data) !== accountDigest(e.decision)) return null;
    const a = result.data, c = a.consent;
    return participant(a.owner) && a.owner === c.member && a.scopeDigest === id && c.org === s.org &&
      c.chainId === s.chainId && c.profile === s.profile && id === accountDigest(base(c.member)) &&
      bound(e, 'consent', a.owner, id) ? a : null;
  }
  async function readDecision(id: string) {
    if (!live(p.now()) || !s.participants.some(v => v === id)) return null;
    const raw = await p.records.consent(id);
    const result = privateReceipt.safeParse(s.boundHolder ? raw : { envelope: raw });
    if (!result.success) return null;
    const { envelope, challenge } = result.data;
    const decision = authorized(envelope, id);
    if (!decision || !await verify(envelope, challenge)) return null;
    return { decision, challenge };
  }
  const holder: Holder = {
    readSituation,
    async readAuthorization(id) {
      // Include a signed withdrawal so the durable revision barrier advances even after expiry.
      return (await readDecision(id))?.decision ?? null;
    },
    async confirmControl(id, requestDigest, consentDigest, challengeDigest) {
      if (!s.boundHolder || ![id, requestDigest, consentDigest, challengeDigest].every(x => digest.safeParse(x).success))
        return false;
      const receipt = await readDecision(id);
      if (!receipt?.challenge) return false;
      const c = receipt.decision.consent, t = p.now();
      return c.status === 'active' && c.validFrom <= t && t < c.validUntil &&
        c.requestDigest === requestDigest && accountDigest(c) === consentDigest &&
        accountDigest(receipt.challenge) === challengeDigest && challengeMatches(receipt.challenge, base(c.member), t);
    },
  };
  const church: Source = {
    readMandate, readApproval,
    readAccountSignature: q => !s.boundHolder && participant(q.address) ? authentic(q)
      : Promise.resolve({ kind: 'unread', reason: 'outside_approved_scope' }),
    async readRecord(org, key) {
      const member = memberFromKey(key) || key.split(':').at(-1);
      if (org !== s.org || !member || !participant(member) ||
          (key !== membershipRecordKey(member) && key !== organizationRequestKey(s.profile, member))) return null;
      return p.readRecord(org, key);
    },
    async readSituation(scope) {
      const who = approvalSubject(scope);
      if (!who) return null;
      const fact = await readSituation(base(who));
      if (!fact || fact.situation.admittedAt !== scope.admittedAt) return null;
      const { situation, observedAt, freshUntil } = fact;
      return { situation, observedAt, freshUntil, organization: scope.organization, subject: scope.subject };
    },
    async readControl(scope) {
      if (!approvalSubject(scope)) return null;
      const result = controlSchema.safeParse(await p.records.control(accountDigest(scope)));
      return result.success && !!s.boundHolder === !!result.data.wrapper &&
        challengeMatches(result.data.challenge, scope, p.now()) ? result.data : null;
    },
  };
  function challengeMatches(c: AccountSubjectControlBody, scope: Scope, t: number) {
    return live(t) && c.issuer === scope.issuer && c.subject === scope.subject &&
      c.definitionDigest === s.definitionDigest && c.agreementDigest === s.agreementDigest &&
      c.created <= t && t < c.expires && c.expires - c.created <= 60;
  }
  const signer = {
    readAccountSignature: (q: Parameters<typeof authentic>[0]) => q.address === s.org ? authentic(q)
      : Promise.resolve({ kind: 'unread', reason: 'outside_approved_scope' } as const),
    async claims(input: MembershipOrder) {
      const order = parseMembershipOrder(input, s.chainId, s.org, p.now());
      if (!order) return null;
      const scope = membershipApprovalScopeSchema.strip().parse(order);
      const [fact, approval, grant] = await Promise.all([church.readSituation(scope), readApproval(scope), readMandate(scope)]);
      const t = p.now();
      if (!live(t) || !fact || !approval || !grant || t >= Math.min(fact.freshUntil, grant.freshUntil, order.freshUntil) ||
          accountDigest(approval) !== order.approvalDigest || !approved(approval, t) ||
          Object.entries(fact.situation).some(([k, v]) => approval[k as keyof typeof approval] !== v) ||
          (['admissionDigest', 'acceptanceDigest', 'membershipEpoch', 'membershipUntil', 'controlDigest',
            'agreementDigest', 'policyDigest', 'definitionDigest', 'credentialValidFrom', 'credentialValidUntil'] as const)
            .some(k => order[k] !== approval[k])) return null;
      return { organization: order.organization, member: true as const };
    },
  };

  // Re-open the exact actor's draft on submit. A browser cannot choose a statement, new
  // membership epoch, issuer nonce, revision, credential lifetime or delivery policy.
  async function review(input: Target) {
    const parsed = choice.safeParse(input);
    if (!parsed.success) return null;
    const target = parsed.data, { member, org, signer, purpose } = target;
    if (!participant(member) || org !== s.org || target.chainId !== s.chainId || signer === org ||
        (purpose === 'consent') !== (member === signer)) return null;
    const draft = reviewMembership(await p.records.draft(target), target, p.now());
    if (!draft || draft.envelope.agreementDigest !== s.agreementDigest) return null;
    const grant = 'challenge' in draft ? null : await readMandate(draft.scope);
    if (!('challenge' in draft) && !grant) return null;
    const fact = await readSituation(base(member));
    if (!fact) return null;
    if ('challenge' in draft) {
      const { challenge, envelope: { decision: d } } = draft, c = d.consent;
      if (!pins(c) || c.termsContext !== s.termsContext || c.maxHeadAgeSeconds !== s.maxHeadAgeSeconds ||
          c.maxAnchorDelaySeconds !== s.maxAnchorDelaySeconds || d.situationDigest !== accountDigest(fact.situation) ||
          !challengeMatches(challenge, draft.scope, p.now())) return null;
      const until = Math.min(challenge.expires, c.validUntil, fact.freshUntil);
      return p.now() < until ? { draft, until } : null;
    }
    const a = draft.envelope.decision;
    if (!grant || !pins(a) || !approved(a, p.now()) ||
        Object.entries(fact.situation).some(([k, v]) => a[k as keyof typeof a] !== v)) return null;
    const proof = await church.readControl(draft.scope);
    const body = proof && decodeAccountObject(proof.statement);
    if (!body || !proof || accountDigest(body) !== a.controlDigest) return null;
    const until = Math.min(proof.challenge.expires, a.validUntil, a.credentialValidUntil, grant.freshUntil, fact.freshUntil);
    return p.now() < until ? { draft, until } : null;
  }
  const decisions: Required<MembershipDecisionService> = {
    async bindMandate(input) {
      if (!p.bindMandate || !participant(input.member) || !address.safeParse(input.steward).success ||
          input.org !== s.org || input.steward === input.member || input.steward === s.org) return null;
      const bound = await p.bindMandate(input);
      return bound && membershipDigest.safeParse(bound.mandateDigest).success && live(p.now())
        ? { mandateDigest: bound.mandateDigest } : null;
    },
    async draft(target) { return (await review(target))?.draft ?? null; },
    async submit(input) {
      const parsed = submitSchema.safeParse(input);
      if (!parsed.success) return null;
      const { scope, envelope, control } = parsed.data;
      const member = subject(scope);
      if (!member || (envelope.purpose === 'consent') !== !!control) return null;
      const target = { chainId: s.chainId, member, org: s.org, signer: envelope.signer, purpose: envelope.purpose };
      const current = await review(target);
      if (Object.hasOwn(envelope, 'releaseDigest')) return null;
      const { signature, wrapper, ...unsigned } = envelope;
      if (!current || accountDigest(current.draft) !== accountDigest({ scope, envelope: unsigned,
        ...(control ? { challenge: control.challenge } : {}) })) return null;
      const { releaseDigest } = parsed.data;
      if (s.boundHolder && control) {
        if (!releaseDigest || !wrapper || !control.wrapper || !p.boundHolder?.enrollment || envelope.custodyEpoch !== 0)
          return null;
        try {
          const plan = boundMembershipPlan(await p.boundHolder.enrollment({
            chainId: s.chainId, member, agreementDigest: s.agreementDigest,
          }), scope.subject, s.agreementDigest);
          const secured = decodeAccountObject(control.statement);
          const inner = (secured?.proof as { proofValue?: Hex } | undefined)?.proofValue;
          if (!inner || boundIssuerRelease({ review: current.draft, plan }) !== releaseDigest ||
              boundMembershipWrapper(plan, signature as Hex) !== wrapper ||
              boundMembershipWrapper(plan, inner) !== control.wrapper) return null;
          // Store the signed receipt on the private envelope, never in a VC or an approval.
          envelope.releaseDigest = releaseDigest;
        } catch { return null; }
      } else if (releaseDigest !== undefined || wrapper !== undefined || control?.wrapper !== undefined) return null;
      const signedAt = await verify(envelope, control?.challenge);
      if (!signedAt) return null;
      let deadline = Math.min(signedAt.until, current.until);
      const commit = async () => {
        if (!live(p.now()) || p.now() >= deadline) return null;
        const response = await p.records.commit(parsed.data, deadline);
        return response?.accepted === true ? { accepted: true as const } : null;
      };
      if (!control) return commit();
      // Storing consent binds the response to the original challenge. Only the church
      // can consume the issuer's nonce later, inside the reservation transaction.
      const proof = await verifyMembershipControl(s, p.boundHolder, {
        ...control, agreement: agreement(s, scope.organization),
        ports: { now: p.now, accounts: { readAccountSignature: church.readAccountSignature },
          async consumeChallenge(q) {
            if (q.kind !== 'subject-control' || q.issuer !== scope.issuer || q.subject !== scope.subject ||
                q.nonce !== control.challenge.nonce || !await commit()) return { kind: 'refused' };
            return { kind: 'consumed' };
          } },
      }, block => { deadline = Math.min(deadline, block.timestamp + s.maxHeadAgeSeconds + 1); });
      return proof.result === 'valid' ? { accepted: true } : null;
    },
  };
  return { church, holder, signer, decisions };
}
