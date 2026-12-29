// Isolated operator-side policy. The only endpoint accepts typed operations.
// The trust configuration, caller, on-chain checks, ledger and signers are
// supplied at startup and cannot be selected by a request.
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import { sha256, type Hex } from 'viem';
import {
  CAPABILITY_RAR_TYPE, DEFAULT_SUBSET_HANDLERS, ISSUANCE_RAR_TYPE, ROOT_AUTHORITY, boundEvidenceClaims,
  capabilityHandler, buildDigestBindingCaveat, hashDelegation, createIssuanceRelease,
  createPresentationRelease, intentDigest, parseAudienceBoundChallenge, readMandate, verifyMandateForStep,
  type Address, type IssuanceStepV1, type MandateUseLedger, type MethodAuthorizationChecks,
} from '@agenticprimitives/delegation';
import { openAcChallenge } from '@agenticprimitives/privacy-credentials';
import { prepareApprovedIssue, type IssueClaims } from './prepare.js';
import { checkEstateBadge, checkEstateBadgeEvidence, estateBadgeOrder, estateBadgePolicy, reservedSibling, reservedStanding } from './estate-badge.js';
import { estateCredentialTypeById, type EstateEvidencePorts } from '../estate-credential-types.js';
import type { EstateBadgeOrder, IssueOrder } from './client.js';
import { untimed, type StageClock } from './stage-clock.js';

const address = z.templateLiteral(['0x', z.string().regex(/^[a-fA-F0-9]{40}$/)])
  .refine(value => !/^0x0{40}$/i.test(value)).transform(v => v.toLowerCase() as Address);
const hex = z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).transform(v => v as Hex);
const digest = z.string().regex(/^0x[\da-f]{64}$/).transform(v => v as Hex);
const seconds = z.number().int().positive();
const key = z.string().regex(/^[\w.:-]{1,200}$/);
const facet = z.string().regex(/^issuer-key:[\w.:-]{1,189}$/);
export const wire = z.strictObject({
  delegator: address, delegate: address, authority: digest, signature: hex,
  salt: z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/).transform(v => BigInt(v)),
  caveats: z.array(z.strictObject({ enforcer: address, terms: hex, args: hex.optional() })).min(1).max(32),
});
const holderKey = z.strictObject({
  kty: z.literal('EC'), crv: z.literal('P-256'),
  x: z.string().regex(/^[\w-]{43}$/), y: z.string().regex(/^[\w-]{43}$/),
});
const issue = z.strictObject({
  kind: z.enum(['membership', 'reader']), subject: address, keyId: facet, akcsKeyId: key,
  credentialType: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), operation: z.string().max(66),
  issuer: z.string().max(100), holderKey, size: z.enum(['1k', '2k', '4k', '8k']),
  claims: z.array(z.strictObject({ key: z.string().regex(/^\w{1,40}$/), value: z.string().regex(/^\d{7}$/) })).min(1).max(100),
  expiresAt: seconds.optional(),
});
const wallet = z.strictObject({
  kind: z.literal('wallet'), subject: address, keyId: facet, operation: digest, holderKey,
  credentialType: z.literal('MyOrgWalletStatement'), expiresAt: seconds, pseudonym: digest,
  draft: z.strictObject({
    type: z.string().regex(/^[A-Z][A-Za-z0-9]{0,48}Credential$/), statement: z.string().min(1).max(2000),
    validFrom: z.string().max(64), claims: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,40}$/), z.string().max(300)),
  }),
});
const presentation = z.strictObject({
  kind: z.literal('presentation'), actor: address, holder: address, keyId: key,
  statement: z.strictObject({ audience: z.string().min(1).max(512), predicateDigest: digest, issuerKeyId: facet }),
  parent: wire, mandate: wire, challenge: z.string().min(1).max(4096),
});
const readerPurchase = z.strictObject({ kind: z.literal('reader-purchase'), actor: address, holder: address, keyId: key });
/** WHICH standing wire and WHICH approver key authorize an estate credential type (Ring 0 spec 465 §6.2.3;
 *  delegation `IssuanceStandingPins`). The operator installs both beside the facet after the ceremony
 *  (issuance-standing.ts). They are configuration of this verifier and never a field of a request. */
export const standingPins = z.strictObject({ standingHash: digest, approver: address });
const envelope = z.strictObject({ chainId: seconds, tenantId: key, request: z.union([issue, wallet, estateBadgeOrder, presentation, readerPurchase]) });
export const authorityConfig = z.strictObject({
  tenantId: key, chainId: seconds, issuer: z.url({ protocol: /^https$/ }).refine(v => new URL(v).origin === v), audience: z.string().min(1).max(256),
  enforcers: z.strictObject({ delegationManager: address, digestBinding: address, allowedMethods: address,
    allowedTargets: address, timestamp: address, value: address }),
  facets: z.array(z.strictObject({
    kind: z.enum(['wallet', 'membership', 'reader', 'estate-membership']), actor: address, subject: address,
    keyId: facet, akcsKeyId: key.optional(), credentialType: z.string().min(1).max(128),
    profile: z.literal('reserved').optional(), badge: estateBadgePolicy.optional(),
    // Absent on an estate facet, every order for that type is refused: there is no other path for an estate type.
    standing: standingPins.optional(),
  }).refine(f => f.kind === 'estate-membership'
    ? f.badge && f.akcsKeyId && !!estateCredentialTypeById(f.credentialType, f.profile) && f.standing?.approver !== f.actor && f.standing?.approver !== f.subject
    : !f.profile && !f.badge && !f.standing && !estateCredentialTypeById(f.credentialType) && !f.keyId.startsWith('issuer-key:vc-jose:'))),
  callers: z.array(z.strictObject({
    role: z.enum(['issuer', 'holder']), actor: address, tokenHash: digest, expiresAt: seconds, validFrom: seconds,
  })).min(1),
}).refine(config => config.facets.every(f => {
  if (f.kind !== 'estate-membership') return true;
  const peers = config.facets.filter(p => p.actor === f.actor && p.subject === f.subject && p.kind === f.kind &&
    p.keyId === f.keyId && p.akcsKeyId === f.akcsKeyId && p.credentialType === f.credentialType);
  if (peers.filter(p => p.profile === f.profile).length !== 1) return false;
  return !f.profile || reservedSibling(peers.find(p => !p.profile), f);
}));
export type AuthorityConfig = z.output<typeof authorityConfig>;
/** What the evidence signer is shown for one estate credential: everything this authority judged, so the signer
 *  judges the badge and the two wires again against its own pins (estate-evidence-broker.ts). */
export interface EstateEvidenceRequest {
  actor: Address;
  order: EstateBadgeOrder;
  /** The approver's `{ connection, badge }`, as received. */
  approval: unknown;
  /** The per-credential child and the standing wire, as received (wire-shaped, salt as a decimal string). */
  mandate: unknown;
  standing: unknown;
  /** The evidence claims this authority computed from the badge. The signer computes its own and compares. */
  claims: IssueClaims;
  /** Unix seconds. The token ends by here at the latest. */
  until: number;
}
/** The chain as ONE estate judgement sees it (operator-chain.ts `chainJudgement`): one verified head for the custody
 *  read and the delegation checks. Its answers count only when `settled()` is true, asked after the last read. */
export interface EstateJudgement {
  checks(): Promise<MethodAuthorizationChecks>;
  custodies?: EstateEvidencePorts['custodies'];
  ownsName?: EstateEvidencePorts['ownsName'];
  /** What this judgement is about to read, sent together. It decides nothing and spends nothing. */
  ahead(reads: { order: EstateBadgeOrder; approval: unknown; mandate: z.output<typeof wire>; standing: z.output<typeof wire> }): void;
  settled(): Promise<boolean>;
}
export interface ReleasePorts {
  config(): AuthorityConfig;
  now(): number;
  checks(role: 'holder' | 'issuer'): Promise<MethodAuthorizationChecks>;
  /** The independent approval for an order. For an estate credential type: `{ wire, standing, approval }`. */
  grant(id: Hex, intent: ReturnType<typeof issueIntent>): Promise<unknown>;
  deviceGrant(binding: Hex): Promise<unknown>;
  uses: MandateUseLedger;
  /** Single use, all keys or none. Synchronous over a local database, a promise over a Durable Object. */
  consume(...keys: string[]): boolean | Promise<boolean>;
  signer: { kid: string; sign(bytes: Uint8Array): Promise<Uint8Array> };
  device(keyId: string): Promise<{ sign(bytes: Uint8Array, evidence: { evidenceToken: string; audience: string }): Promise<Uint8Array> }>;
  /** This authority's OWN evidence reads for the estate's types (estate-credential-types.ts): its chain reader for
   *  the custody rule, and its mailbox receipt verifier and single-use ledger. A type whose reader is absent is refused. */
  estateEvidence?: Pick<EstateEvidencePorts, 'mailbox' | 'custodies' | 'reserved' | 'ownsName'>;
  /** A new view of the chain for one estate judgement. Called once at the start of each, never kept. Absent, a
   *  judgement reads through `checks` and `estateEvidence.custodies`, each with its own block. */
  estateJudgement?(): EstateJudgement;
  /** Milliseconds per stage, for the operator's log. */
  stages?: StageClock;
  /** Where the evidence key and the issuing key are reached only from another process (spec 465 §6.2.3 "Where it
   *  runs": the policy is a Worker, the signatures stay off Cloudflare): the estate station's answer for one estate
   *  credential, which is the ISSUING SIGNATURE itself (base64url, 64 bytes). The station is shown what was judged
   *  here and judges it again. When this port is set, `signer` is never used for an estate type and the answer
   *  carries `signature` and no evidence token. Absent, this process holds the evidence key and `signer` signs. */
  estateSignature?(request: EstateEvidenceRequest): Promise<string>;
}

function need(ok: unknown): asserts ok {
  if (!ok) throw Error('evidence_denied');
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const same = (a: Hex, b: Hex) => timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function issueIntent(config: Pick<AuthorityConfig, 'chainId' | 'tenantId' | 'issuer' | 'audience'>,
  actor: Address, request: IssueOrder, credentialDigest?: Hex) {
  const { chainId, tenantId, issuer, audience } = config;
  return { type: 'CredentialEvidenceOrderV1', chainId, tenantId, issuer, audience, actor, request,
    ...(credentialDigest ? { credentialDigest } : {}) };
}
// An issuer's own approver constructs this from its authorized facts.
// No signing key or approval API is installed in either workload.
// Never for an estate credential type: those are authorized by a child of the pinned standing wire
// (issuance-standing.ts), and a root grant for one is refused here and by the authority.
export function unsignedIssueGrant(policy: AuthorityConfig, delegate: Address, order: IssueOrder, validAfter: number) {
  const config = authorityConfig.parse(policy);
  const actor = address.parse(delegate);
  const request = z.union([issue, wallet]).parse(order);
  const intent = issueIntent(config, actor, request);
  const id = intentDigest(intent);
  const { enforcers } = config;
  const requirements = {
    type: CAPABILITY_RAR_TYPE, actions: ['credential.issue'], locations: [request.subject],
    intentDigest: id, validAfter: seconds.parse(validAfter), validUntil: validAfter + 300,
  };
  const delegation = {
    delegator: request.subject, delegate: actor, authority: ROOT_AUTHORITY,
    salt: BigInt('0x' + crypto.randomUUID().replaceAll('-', '')), signature: '0x' as Hex,
    caveats: [...capabilityHandler.toCaveats(requirements, enforcers), buildDigestBindingCaveat(enforcers.digestBinding, 'intent', id)],
  };
  return { id, digest: hashDelegation(delegation, config.chainId, enforcers.delegationManager),
    wire: { ...delegation, salt: String(delegation.salt) } };
}

export function deviceBinding(config: Pick<AuthorityConfig, 'chainId' | 'tenantId'>, actor: Address, holder: Address, keyId: string) {
  return intentDigest({ type: 'HolderDeviceV1', chainId: config.chainId, tenantId: config.tenantId, actor, holder, keyId });
}

export function createEvidenceAuthority(ports: ReleasePorts) {
  return async function release(token: string, body: unknown) {
    const config = authorityConfig.parse(ports.config());
    const { issuer, audience, enforcers } = config;
    const snapshot = intentDigest(config);
    const start = seconds.parse(ports.now());
    need(/^[\w-]{43,256}$/.test(token));
    const matches = config.callers.filter(c => same(c.tokenHash, sha256(new TextEncoder().encode(token))));
    const caller = matches[0];
    need(caller && matches.length === 1);
    const { actor } = caller;
    function current() {
      need(intentDigest(authorityConfig.parse(ports.config())) === snapshot);
      const at = seconds.parse(ports.now());
      need(start <= at && at - start < 25 && at >= caller!.validFrom && at < caller!.expiresAt);
      return at;
    }
    current();
    const { chainId, tenantId, request } = envelope.parse(body);
    need(chainId === config.chainId && tenantId === config.tenantId &&
      caller.role === (request.kind === 'presentation' || request.kind === 'reader-purchase' ? 'holder' : 'issuer'));
    // Every HSM use is enclosed by independent live authority checks. The
    // evidence token never names a digest supplied by the invoking process.
    async function mint(subject: string, claims: Record<string, string>, until: number) {
      const t = current();
      const exp = Math.min(t + 60, caller!.expiresAt, until);
      need(exp > t);
      const input = encode({ alg: 'ES256', typ: 'JWT', kid: ports.signer.kid }) + '.' +
        encode({ iss: issuer, aud: audience, sub: subject, iat: t, nbf: t, exp, jti: crypto.randomUUID(), ...claims });
      const signature = await ports.signer.sign(new TextEncoder().encode(input));
      need(signature.length === 64 && current() < exp);
      return input + '.' + Buffer.from(signature).toString('base64url');
    }

    if (request.kind === 'presentation' || request.kind === 'reader-purchase') {
      const { keyId, holder } = request;
      need(actor === request.actor && holder !== actor);
      const binding = deviceBinding(config, actor, holder, keyId);
      async function activeDevice() {
        const entry = z.strictObject({ binding: digest, validFrom: seconds, expiresAt: seconds }).parse(await ports.deviceGrant(binding));
        const t = current();
        need(entry.binding === binding && entry.validFrom <= t && t < entry.expiresAt);
        return entry.expiresAt;
      }
      await activeDevice();
      // One purchase per independently enrolled reader key. This request
      // grants no permission and never calls either signer.
      if (request.kind === 'reader-purchase') {
        need(await ports.consume('reader-purchase:' + binding));
        return { reserved: true };
      }
      const { mandate, parent, statement, challenge } = request;
      const bytes = new TextEncoder().encode(challenge);
      const bound = parseAudienceBoundChallenge(bytes);
      need(bound && challenge === openAcChallenge({ audience: statement.audience, nonce: bound.nonce }));
      const checks = await ports.checks('holder');
      const caps = { mandate, holder, chain: [mandate, parent], actor, enforcers, checks, now: current };
      const release = createPresentationRelease({
        ...caps,
        evidence: async facts => {
          const until = await activeDevice();
          const ref = checks.delegationDigest(mandate);
          need(await ports.consume('mandate:' + ref, 'challenge:' + intentDigest({ binding, digest: facts.digest })));
          return { evidenceToken: await mint(facts.subject, boundEvidenceClaims(facts), until), audience: facts.venue };
        },
        signer: {
          async sign(message, evidence) {
            need(evidence);
            const device = await ports.device(keyId);
            await activeDevice();
            const fresh = createPresentationRelease({ ...caps, checks: await ports.checks('holder'), signer: device });
            need((await fresh.judge(statement)).decision === 'allow');
            current();
            return device.sign(message, evidence);
          },
        },
      });
      const signature = await release.sign(statement, bytes);
      need(signature.length === 64);
      return { signature: Buffer.from(signature).toString('base64url') };
    }

    const { subject, kind, operation, credentialType } = request;
    const expiresAt = kind === 'estate-membership' ? undefined : request.expiresAt;
    need(subject !== actor && (!expiresAt || expiresAt > start));
    const pins = config.facets.filter(f => f.actor === actor && f.subject === subject && f.keyId === request.keyId &&
      f.credentialType === credentialType && f.kind === kind &&
      f.profile === (request.kind === 'estate-membership' ? request.profile : undefined) && f.akcsKeyId === (kind === 'wallet' ? undefined : request.akcsKeyId));
    need(pins.length === 1);
    if (kind === 'wallet') {
      need(chainId === 34348 && expiresAt! <= start + 650 && Number.isFinite(Date.parse(request.draft.validFrom)));
    } else if (kind === 'estate-membership') {
      need(request.member !== subject && request.member !== actor && pins[0]?.badge);
      // Reserved issuance always finishes at the independent signer, which
      // verifies the reserved proof again before asking for the JOSE signature.
      if (request.profile === 'reserved') need(ports.estateSignature);
    } else {
      need(request.issuer === 'eip155:' + chainId + ':' + subject &&
        !/statuslist|bitstringstatus/i.test(credentialType) &&
        new Set(request.claims.map(c => c.key)).size === request.claims.length);
      if (kind === 'reader') need(digest.safeParse(operation).success && expiresAt);
      else need(address.safeParse(operation).success && !expiresAt);
    }
    if (kind !== 'estate-membership')
      await crypto.subtle.importKey('jwk', request.holderKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const proposal = issueIntent(config, actor, request);
    const proposalDigest = intentDigest(proposal);
    const holder = crypto.randomUUID();
    let approved: Hex | undefined;
    let badge: ReturnType<typeof checkEstateBadge> | undefined;
    // The root mandate: one wire from the issuer, bound to this order. Every type but the estate's.
    async function checkRoot() {
      need(request.kind !== 'estate-membership');
      const intent = proposal;
      const orderDigest = proposalDigest;
      const presented = wire.parse(await ports.grant(proposalDigest, proposal));
      need(presented.delegator === subject && presented.authority === ROOT_AUTHORITY);
      const requirement = readMandate(presented, CAPABILITY_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS);
      need(requirement && requirement.intentDigest === orderDigest && requirement.validUntil > current() &&
        requirement.validAfter !== undefined && requirement.validUntil - requirement.validAfter <= 300 &&
        requirement.locations?.length === 1 && requirement.locations[0]?.toLowerCase() === subject && requirement.actions.length === 1);
      const checks = await ports.checks('issuer');
      const result = await verifyMandateForStep({
        presented, actor, enforcers, checks, now: current(), handlers: DEFAULT_SUBSET_HANDLERS,
        requirementType: CAPABILITY_RAR_TYPE, uses: ports.uses,
        step: { capability: 'credential.issue', action: 'issue', resource: subject, intent, use: { operation: orderDigest, holder } },
      });
      need(result.decision === 'allow' && !result.obligations.length &&
        (!approved || approved === result.evidence.mandateRef));
      approved = result.evidence.mandateRef;
      const until = Math.min(requirement.validUntil, expiresAt ?? Number.MAX_SAFE_INTEGER);
      need(current() < until);
      return until;
    }
    // AN ESTATE CREDENTIAL TYPE (Ring 0 spec 465 §6.2.3): the approver's child of the pinned standing wire, bound to
    // this credential's digest, and nothing else. The estate's types never take the root-mandate path: the issuer
    // agent's only custodian is a key its runtime signs with, so a mandate signed per credential by that key would be
    // the runtime approving itself.
    let judgements = 0;
    const stages = ports.stages ?? untimed;
    let presentedChain: { mandate: unknown; standing: unknown; approval: unknown } | undefined;
    async function checkEstate() {
      need(request.kind === 'estate-membership');
      const pin = pins[0]!;
      const row = estateCredentialTypeById(request.credentialType, request.profile);
      // No pins, no issuance. The pins come from this authority's configuration only.
      need(row && pin.badge && pin.standing);
      const pass = judgements++ ? 'second' as const : 'first' as const;
      // This judgement's one verified head is taken beside the approver's answer. The judgement after the signature
      // is another one, with its own head.
      const chain = ports.estateJudgement?.();
      // After the signature the same wires are expected again, so their reads at THIS judgement's head start beside the
      // approver's answer (spec 466 L56). Reads only: the checks run on what the approver answers now, and a wire or
      // an approval that differs asks for its own.
      if (chain && presentedChain) {
        const { mandate, standing, approval } = presentedChain;
        chain.ahead({ order: request, approval, mandate: wire.parse(mandate), standing: wire.parse(standing) });
      }
      const receipt = z.strictObject({ wire: z.unknown(), standing: z.unknown(), approval: z.unknown() })
        .parse(await stages.time(`${pass}_grant`, () => ports.grant(proposalDigest, proposal)));
      // The badge is rebuilt from the estate's own current records and checked against this authority's pins.
      const live = checkEstateBadge(request, chainId, pin.badge, receipt.approval, current());
      const mandate = wire.parse(receipt.wire), standing = wire.parse(receipt.standing);
      // The custody read and the delegation chain's reads travel together, at that head. The checks below then run in
      // their order and find their answers there: a refusal by one still stops everything after it.
      chain?.ahead({ order: request, approval: receipt.approval, mandate, standing });
      // The row's evidence, checked AGAIN here: this authority's own chain read of custody, or its own verification
      // of the mailbox receipt, spent in its own ledger.
      const badgePins = pin.badge;
      await stages.time(`${pass}_evidence`, () => checkEstateBadgeEvidence(request, chainId, badgePins, receipt.approval,
        chain ? { ...ports.estateEvidence, custodies: chain.custodies, ...(chain.ownsName ? { ownsName: chain.ownsName } : {}) } : ports.estateEvidence, current()));
      // The checked connection and BOTH slot reservations must stay fixed,
      // even when a change would leave the vc+jwt bytes identical.
      need(!badge || badge.approvalDigest === live.approvalDigest);
      badge = live;
      const step: IssuanceStepV1 = {
        credentialDigest: live.credentialDigest, credentialTypeDigest: pin.badge.definitionDigest, policyDigest: pin.badge.policyDigest,
        issuerKeyId: request.keyId, audience, ruleId: row.ruleId,
      };
      // Pins first, then both shapes, the whole chain on chain now, and last the mandate's single use (delegation
      // `createIssuanceRelease`). Built per check: nothing is remembered from one judgement to the next.
      // The single use is the last thing the judge does, after every chain read. The exit comparison goes right before
      // it: a head that stopped being canonical refuses, and the mandate is not spent.
      let settled = !chain;
      const uses: MandateUseLedger = chain ? { ...ports.uses, claim: async (use) => {
        need(settled = await stages.time(`${pass}_exit`, () => chain.settled()));
        return ports.uses.claim(use);
      } } : ports.uses;
      if (request.profile === 'reserved') need(reservedStanding(standing, enforcers, step));
      const standingPin = pin.standing;
      const decision = await stages.time(`${pass}_delegation`, async () => createIssuanceRelease({
        mandate, standing, issuer: subject, actor, pins: standingPin, enforcers,
        checks: await (chain ? chain.checks() : ports.checks('issuer')), now: current, uses, holder,
      }).judge(step));
      need(settled);
      need(decision.decision === 'allow' && !decision.obligations.length &&
        (!approved || approved === decision.evidence.mandateRef));
      approved = decision.evidence.mandateRef;
      presentedChain = { mandate: receipt.wire, standing: receipt.standing, approval: receipt.approval };
      const until = Math.min(readMandate(mandate, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS)?.validUntil ?? 0, live.expiresAt);
      need(current() < until);
      return until;
    }
    let signature: string | undefined;
    const check = kind === 'estate-membership' ? checkEstate : checkRoot;
    // TWO JUDGEMENTS, around the signature (spec 466 L9). The whole check runs immediately before the signature and
    // again after it. Between the first and the signature there is no call out of this process: `prepareApprovedIssue`
    // only builds the bytes to sign from the document the check returned, and its callback goes straight to the
    // single use and the signer. (A third, identical check used to run inside the callback, 0 s after the first.)
    // The check after the signature is what catches a change made while the key was signing.
    const until = await check();
    const result = await prepareApprovedIssue(request, current(), async (principal, claims) => {
      need(current() < until);
      need(await stages.time('spend', () => ports.consume('order:' + approved, ...(kind === 'membership' ? [] : [kind + ':' + operation]))));
      if (request.kind !== 'estate-membership' || !ports.estateSignature) return mint(principal, claims, until);
      // The keys are reached from another process. It is shown what was judged here and judges it again.
      const ask = { actor, order: request, ...presentedChain!, claims, until: Math.min(until, current() + 60, caller!.expiresAt) };
      const answer = await stages.time('signature', () => ports.estateSignature!(ask));
      need(typeof answer === 'string' && /^[\w-]{86}$/.test(answer) && current() < until);
      signature = answer;
      return '';
    }, badge);
    await check();
    // The station's answer is the signature. No evidence token exists outside the station.
    if (signature) return { input: result.input, signature, disclosures: result.disclosures };
    return result;
  };
}
