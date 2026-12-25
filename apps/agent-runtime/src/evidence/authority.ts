// Isolated operator-side policy. The only endpoint accepts typed operations.
// The trust configuration, caller, on-chain checks, ledger and signers are
// supplied at startup and cannot be selected by a request.
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import { sha256, type Hex } from 'viem';
import {
  CAPABILITY_RAR_TYPE, DEFAULT_SUBSET_HANDLERS, ROOT_AUTHORITY, boundEvidenceClaims,
  capabilityHandler, buildDigestBindingCaveat, hashDelegation,
  createPresentationRelease, intentDigest, parseAudienceBoundChallenge, readMandate, verifyMandateForStep,
  type Address, type MandateUseLedger, type MethodAuthorizationChecks,
} from '@agenticprimitives/delegation';
import { openAcChallenge } from '@agenticprimitives/privacy-credentials';
import { prepareApprovedIssue } from './prepare.js';
import { checkEstateBadge, checkEstateBadgeEvidence, estateBadgeOrder, estateBadgePolicy } from './estate-badge.js';
import { estateCredentialTypeById, type EstateEvidencePorts } from '../estate-credential-types.js';
import type { IssueOrder } from './client.js';

const address = z.templateLiteral(['0x', z.string().regex(/^[a-fA-F0-9]{40}$/)])
  .refine(value => !/^0x0{40}$/i.test(value)).transform(v => v.toLowerCase() as Address);
const hex = z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).transform(v => v as Hex);
const digest = z.string().regex(/^0x[\da-f]{64}$/).transform(v => v as Hex);
const seconds = z.number().int().positive();
const key = z.string().regex(/^[\w.:-]{1,200}$/);
const facet = z.string().regex(/^issuer-key:[\w.:-]{1,189}$/);
const wire = z.strictObject({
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
const envelope = z.strictObject({ chainId: seconds, tenantId: key, request: z.union([issue, wallet, estateBadgeOrder, presentation, readerPurchase]) });
export const authorityConfig = z.strictObject({
  tenantId: key, chainId: seconds, issuer: z.url({ protocol: /^https$/ }).refine(v => new URL(v).origin === v), audience: z.string().min(1).max(256),
  enforcers: z.strictObject({ delegationManager: address, digestBinding: address, allowedMethods: address,
    allowedTargets: address, timestamp: address, value: address }),
  facets: z.array(z.strictObject({
    kind: z.enum(['wallet', 'membership', 'reader', 'estate-membership']), actor: address, subject: address,
    keyId: facet, akcsKeyId: key.optional(), credentialType: z.string().min(1).max(128),
    badge: estateBadgePolicy.optional(),
  }).refine(f => f.kind === 'estate-membership'
    ? f.badge && f.akcsKeyId && !!estateCredentialTypeById(f.credentialType)
    : !f.badge && !estateCredentialTypeById(f.credentialType) && !f.keyId.startsWith('issuer-key:vc-jose:'))),
  callers: z.array(z.strictObject({
    role: z.enum(['issuer', 'holder']), actor: address, tokenHash: digest, expiresAt: seconds, validFrom: seconds,
  })).min(1),
});
export type AuthorityConfig = z.output<typeof authorityConfig>;
interface ReleasePorts {
  config(): AuthorityConfig;
  now(): number;
  checks(role: 'holder' | 'issuer'): Promise<MethodAuthorizationChecks>;
  grant(id: Hex, intent: ReturnType<typeof issueIntent>): Promise<unknown>;
  deviceGrant(binding: Hex): Promise<unknown>;
  uses: MandateUseLedger;
  consume(...keys: string[]): boolean;
  signer: { kid: string; sign(bytes: Uint8Array): Promise<Uint8Array> };
  device(keyId: string): Promise<{ sign(bytes: Uint8Array, evidence: { evidenceToken: string; audience: string }): Promise<Uint8Array> }>;
  /** This authority's own mailbox receipt verifier and single-use ledger (estate-credential-types.ts). Absent: a type whose evidence is a mailbox receipt is refused. */
  estateEvidence?: Pick<EstateEvidencePorts, 'mailbox'>;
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
export function unsignedIssueGrant(policy: AuthorityConfig, delegate: Address, order: IssueOrder, validAfter: number, credentialDigest?: Hex) {
  const config = authorityConfig.parse(policy);
  const actor = address.parse(delegate);
  const request = z.union([issue, wallet, estateBadgeOrder]).parse(order);
  need(request.kind === 'estate-membership' ? digest.safeParse(credentialDigest).success : credentialDigest === undefined);
  const intent = issueIntent(config, actor, request, credentialDigest);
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
        need(ports.consume('reader-purchase:' + binding));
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
          need(ports.consume('mandate:' + ref, 'challenge:' + intentDigest({ binding, digest: facts.digest })));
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
      f.credentialType === credentialType && f.kind === kind && f.akcsKeyId === (kind === 'wallet' ? undefined : request.akcsKeyId));
    need(pins.length === 1);
    if (kind === 'wallet') {
      need(chainId === 34348 && expiresAt! <= start + 650 && Number.isFinite(Date.parse(request.draft.validFrom)));
    } else if (kind === 'estate-membership') {
      need(request.member !== subject && request.member !== actor && pins[0]?.badge);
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
    async function check() {
      const response = await ports.grant(proposalDigest, proposal);
      // Badge proposals contain references only. The issuer mandate additionally
      // binds the exact document built from the estate's own current records.
      let grant = response;
      if (request.kind === 'estate-membership') {
        const receipt = z.strictObject({ wire: z.unknown(), approval: z.unknown() }).parse(response);
        const live = checkEstateBadge(request, chainId, pins[0]!.badge!, receipt.approval, current());
        await checkEstateBadgeEvidence(request, chainId, pins[0]!.badge!, receipt.approval, ports.estateEvidence, current());
        // The checked connection and BOTH slot reservations must stay fixed,
        // even when a change would leave the vc+jwt bytes identical.
        need(!badge || badge.approvalDigest === live.approvalDigest);
        badge = live;
        grant = receipt.wire;
      }
      const intent = badge ? issueIntent(config, actor, proposal.request, badge.credentialDigest) : proposal;
      const orderDigest = intentDigest(intent);
      const presented = wire.parse(grant);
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
      const until = Math.min(requirement.validUntil, badge?.expiresAt ?? expiresAt ?? Number.MAX_SAFE_INTEGER);
      need(current() < until);
      return until;
    }
    await check();
    const result = await prepareApprovedIssue(request, current(), async (principal, claims) => {
      const until = await check();
      need(ports.consume('order:' + approved, ...(kind === 'membership' ? [] : [kind + ':' + operation])));
      return mint(principal, claims, until);
    }, badge);
    await check();
    return result;
  };
}
