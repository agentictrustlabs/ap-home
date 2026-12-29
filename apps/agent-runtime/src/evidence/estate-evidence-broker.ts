// THE ESTATE STATION'S AUTHORITY, on the operator's host (Ring 0 spec 465 §6.2.3 "Where it runs": the evidence
// signature and the issuing signature stay off Cloudflare).
//
// The estate's issuer keys are in the estate's own tenant on the isolated key-service listener, beside the email and
// naming stations. That listener is reached only from this host. So this process does two things no Worker does:
// it signs the issuance evidence with the host's managed key, and it asks the key service for the issuing signature
// under that evidence, with a 30-second token from the station's workload exchange. The authority Worker gets back
// a signature over one credential. It never gets an evidence token or a key-service token.
//
// The authority's policy runs as a Worker (estate-authority-worker.ts). This is the other half: a checker the
// station's process mounts as its one route (estate-server.ts, `/v1/estate-authority/issue`). It is shown what the
// Worker judged and trusts none of it. From ITS OWN pins and ITS OWN reads it checks again:
//
//   the issuer agent, the issuer actor, the facet key id and the facet's public key;
//   the credential type is one of the pinned rows, under that row's definition and policy digests;
//   the badge: `checkEstateBadge`, the same closed profile the approver and the authority check;
//   the row's evidence: custody of the member's agent now, through this host's own chain reader; or the mailbox
//     receipt, with this host's own pinned key and its own single-use ledger;
//   the standing wire's hash and the approver key are the pinned ones, and the child is the approver's (its
//     signature is recovered here), from the approver to the pinned actor, bound to THIS credential's digest under
//     the pinned type, policy, facet, audience and rule, live now and at most 300 seconds long;
//   the evidence claims and the signing input: rebuilt here from the badge with Core's own serialization; the
//     caller's claims are only compared.
//
// Then, once per child and once per operation, it signs evidence for exactly that input (at most 30 seconds) and
// asks the key service for the one signature, which it verifies against the pinned facet key before it answers.
//
// WHAT IT DOES NOT CHECK. Whether the standing wire is approved and unrevoked on chain now: that is the authority
// Worker's read (`createIssuanceRelease` over its verified head). The pins here mean a compromised authority Worker
// still cannot get a signature for another issuer, another key, another type, a document the approver key did not
// authorize, a member whose custody this host cannot read, or a standing wire the operator did not install here.
//
// THE EVIDENCE KEY IS A TRUST ANCHOR ACROSS TENANTS. The key service has one evidence verifier and the token carries
// no tenant (it names the digest, the issuer facet key id and the credential type). The token minted here never
// leaves this process except to the key service.
import { z } from 'zod';
import { recoverAddress, type Address } from 'viem';
import {
  DEFAULT_SUBSET_HANDLERS, ISSUANCE_MANDATE_MAX_SECONDS, ISSUANCE_RAR_TYPE, ROOT_AUTHORITY, hashDelegation, intentDigest,
  issuanceIntent, readDigestBindings, readMandate, type Delegation,
} from '@agenticprimitives/delegation';
import { createAkcsEs256Signer } from '@agenticprimitives/key-custody';
import { parseMailboxReceiptKey } from '@ap-home/shared/mailbox-receipt';
import { estateCredentialTypeById, type EstateEvidencePorts, type MailboxReceiptLedger } from '../estate-credential-types.js';
import { createMailboxReceiptVerifier } from '../estate-mailbox-receipt.js';
import { standingPins, wire } from './authority.js';
import { untimed, type StageClock } from './stage-clock.js';
import { checkEstateBadge, checkEstateBadgeEvidence, estateBadgeOrder, estateBadgePolicy, reservedSibling, reservedStanding } from './estate-badge.js';
import { prepareApprovedIssue, type IssueClaims } from './prepare.js';
import { estateTenant, managedAuthority, origin, point, requireBroker as check, signingAuthority, time, word, type Authority, type Workload } from './email-workload.js';

const address = z.string().regex(/^0x(?!0{40}$)[a-f0-9]{40}$/).transform(v => v as Address);

/** This host's own pins for one estate's issuance. Operator-maintained, in the station's policy file. */
export const estateEvidencePins = z.strictObject({
  /** The isolated key-service listener, as the stations name it. */
  baseUrl: origin,
  /** The estate. Its tenant on the listener is `estateTenant(estate)`. */
  estate: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  /** The tenant that holds the issuing key, when it is not the listener's `<estate>-issuer-v1`: the direct
   *  arrangement names it (estate-signer.ts). Absent, `estateTenant(estate)`. */
  tenantId: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/).optional(),
  chainId: time,
  /** The issuer (Connect) agent and the issuer actor the child is delegated to. */
  subject: address, actor: address,
  /** The vc+jwt facet key id, as the DID names it. The evidence token's `issuer_key_id` and the issuing key's purpose. */
  keyId: z.string().regex(/^issuer-key:vc-jose:[a-z][a-z0-9-]{1,30}-connect-1$/),
  enforcers: z.strictObject({ delegationManager: address, digestBinding: address, allowedMethods: address,
    allowedTargets: address, timestamp: address, value: address }),
  /** One per credential type the estate issues: the type id, the issuing key's id at the key service, the badge pins. */
  types: z.array(z.strictObject({ profile: z.literal('reserved').optional(), standing: standingPins.optional(),
    credentialType: z.string().min(1).max(128), akcsKeyId: z.string().regex(/^[\w.:-]{1,200}$/), badge: estateBadgePolicy })).min(1).max(4),
  standing: standingPins,
  /** The mailbox challenge's public key and audience, as this host pins them. Absent, no mailbox row is signed. */
  mailbox: z.strictObject({ publicKeyJwk: point, audience: z.string().min(1).max(256) }).optional(),
  /** The evidence issuer, audience and managed key the listener verifies. Its audience is also the one the standing
   *  wire names. */
  /** Without `managed` (the direct arrangement) the evidence comes from the `authority` port and from nowhere else. */
  evidence: z.union([signingAuthority, z.strictObject({ issuer: origin, audience: word })]),
}).refine(p => new Set(p.types.map(t => [t.credentialType, t.profile].join('/'))).size === p.types.length &&
  p.types.every(t => {
    if (!estateCredentialTypeById(t.credentialType, t.profile) || t.badge.estate !== p.estate) return false;
    if (!t.profile) return !t.standing;
    const base = p.types.find(row => !row.profile && row.credentialType === t.credentialType);
    return base && reservedSibling({ ...base, standing: p.standing }, t);
  }) &&
  new Set([p.subject, p.actor, p.standing.approver]).size === 3);
export type EstateEvidencePins = z.infer<typeof estateEvidencePins>;

const request = z.strictObject({
  actor: address, order: estateBadgeOrder, approval: z.unknown(), mandate: wire, standing: wire,
  claims: z.unknown(), until: time,
});

export interface EstateEvidenceBrokerPorts {
  /** Milliseconds, as the station's process keeps time. */
  now(): number;
  /** Single use, all keys or none (ledger.ts `consume`). */
  consume(...keys: string[]): boolean;
  /** First value wins (name-broker.ts `issueBindings`): a mailbox receipt is spent for one issuance. */
  bind(key: string, value: string): boolean;
  /** This host's own read: does this credential custody the member's agent on the estate's chain now? Absent, no
   *  custody row is signed. */
  custodies?: NonNullable<EstateEvidencePorts['custodies']>;
  reserved?: EstateEvidencePorts['reserved'];
  /** This host's own reading of the estate's registry. Absent, no Name Registered is signed. */
  ownsName?: EstateEvidencePorts['ownsName'];
  /** The station's 30-second key-service tokens (`emailWorkload` over the estate exchange, or the managed mint).
   *  Absent only with an `issue` port of the caller's own (the direct arrangement: a caller token, no exchange). */
  workload?: Workload;
  /** The transport to the listener. Default `fetch`; the pilot listener is reached through `privateEmailCustody()`. */
  fetch?: typeof fetch;
  /** The evidence signer. Default: the managed key named in the pins. Injected by the tests. */
  authority?: { kid: string; mint(sub: string, expiresAt: number, claims: Record<string, string>): Promise<{ token: string; expiresAt: number }> };
  /** The issuing signature. Default: the key service, under the evidence. Injected by the tests. */
  issue?(input: { tenantId: string; keyId: string; bytes: Uint8Array; evidenceToken: string; audience: string; workload?: Workload }): Promise<Uint8Array>;
}

const bytes = (text: string) => new TextEncoder().encode(text);

/**
 * The checker. `issue(input, lease)` returns the issuing signature for one estate credential, or throws
 * `email_authority_refused`. `lease` is when the caller's permission ends (milliseconds).
 */
export function createEstateEvidenceBroker(config: EstateEvidencePins, ports: EstateEvidenceBrokerPorts) {
  const pins = estateEvidencePins.parse(config);
  // One evidence signer: the port, or the managed key the pins name. Neither is a refusal at start, never a default.
  check(ports.authority || 'managed' in pins.evidence);
  check(ports.issue || ports.workload);
  const authority = ports.authority ?? managedAuthority(pins.evidence as Authority, ports.now);
  const { chainId, enforcers } = pins;
  const audience = pins.evidence.audience;
  const tenantId = pins.tenantId ?? estateTenant(pins.estate)('vc');
  const digestOf = (d: Delegation) => hashDelegation(d, chainId, enforcers.delegationManager);
  const receipts: MailboxReceiptLedger = { claim: async (jti, operation) => ports.bind('estate-receipt:' + jti, operation) };
  const mailboxKey = pins.mailbox ? parseMailboxReceiptKey(JSON.stringify(pins.mailbox.publicKeyJwk)) : null;
  check(!pins.mailbox || mailboxKey);
  const issuing = ports.issue ?? (async ({ keyId, bytes: message, evidenceToken, audience: venue, workload }) => {
    // One signature per call: no retry, the token is the station's own, the key is this estate's in its own tenant.
    const signer = await createAkcsEs256Signer({ baseUrl: pins.baseUrl, tenantId, acceptedProtectionLevels: ['CVM_WRAPPED'], maxRetries: 0,
      tokenProvider: async () => (await workload!('vc')).token, fetch: ports.fetch ?? fetch }, { keyId, signingPurpose: 'ES256_ISSUE_SHA256' });
    return signer.sign(message, { audience: venue, evidenceToken });
  });
  return async function issue(input: unknown, lease: number, stages: StageClock = untimed): Promise<{ signature: string }> {
    const at = ports.now(), now = Math.floor(at / 1000);
    check(lease > at);
    const cmd = request.parse(input);
    const { order } = cmd;
    const row = estateCredentialTypeById(order.credentialType, order.profile);
    const types = pins.types.filter(t => t.credentialType === order.credentialType && t.profile === order.profile && t.akcsKeyId === order.akcsKeyId);
    const type = types[0];
    check(row && type && types.length === 1 && cmd.actor === pins.actor && order.subject === pins.subject && order.keyId === pins.keyId &&
      order.member !== pins.subject && order.member !== pins.actor);
    // The badge, against this host's pins: the issuer, the facet key, the profile, both slots, the member, the window.
    const badge = checkEstateBadge(order, chainId, type.badge, cmd.approval, now);
    // The row's evidence, by this host itself: its own chain read of custody, or its own verification of the
    // mailbox receipt, spent in its own ledger. A row this host cannot check is not signed.
    await stages.time('evidence', () => checkEstateBadgeEvidence(order, chainId, type.badge, cmd.approval, {
      ...(ports.custodies ? { custodies: ports.custodies } : {}),
      ...(ports.reserved ? { reserved: ports.reserved } : {}),
      ...(ports.ownsName ? { ownsName: ports.ownsName } : {}),
      ...(pins.mailbox && mailboxKey ? { mailbox: {
        origin: type.badge.homeOrigin, audience: pins.mailbox.audience, receipts,
        verifyMailboxReceipt: createMailboxReceiptVerifier({ key: mailboxKey, estate: type.badge.estate, origin: type.badge.homeOrigin, audience: pins.mailbox.audience }),
      } } : {}),
    }, now));
    // The two wires, against the pins. The standing wire is the installed one, to the installed approver.
    const standing = cmd.standing as Delegation, mandate = cmd.mandate as Delegation;
    const standingHash = digestOf(standing), mandateRef = digestOf(mandate);
    const pinned = order.profile === 'reserved' ? type.standing : pins.standing;
    check(pinned && standingHash === pinned.standingHash && standing.delegate.toLowerCase() === pinned.approver &&
      standing.delegator.toLowerCase() === pins.subject && standing.authority === ROOT_AUTHORITY &&
      !readDigestBindings(standing.caveats, enforcers.digestBinding).intent &&
      mandate.authority === standingHash && mandate.delegator.toLowerCase() === pinned.approver &&
      mandate.delegate.toLowerCase() === pins.actor);
    // The child is the approver key's own signature over its EIP-712 digest.
    check((await recoverAddress({ hash: mandateRef, signature: mandate.signature })).toLowerCase() === pinned.approver);
    // And it is bound to THIS credential under the pinned type, policy, facet, audience and rule.
    const requirement = readMandate(mandate, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS);
    const step = {
      credentialDigest: badge.credentialDigest, credentialTypeDigest: type.badge.definitionDigest, policyDigest: type.badge.policyDigest,
      issuerKeyId: pins.keyId, audience, ruleId: row.ruleId,
    };
    if (order.profile === 'reserved') check(reservedStanding(standing, enforcers, step));
    const bound = intentDigest(issuanceIntent(step));
    check(requirement && requirement.intentDigest === bound && requirement.validAfter !== undefined && requirement.validAfter >= 1 &&
      requirement.validAfter <= now && now < requirement.validUntil &&
      requirement.validUntil - requirement.validAfter <= ISSUANCE_MANDATE_MAX_SECONDS);
    // The claims and the signing input: built here.
    let claims: IssueClaims | undefined;
    const prepared = await prepareApprovedIssue(order, now, async (_subject, expected) => { claims = expected; return ''; }, badge);
    check(claims && prepared.input && intentDigest({ value: cmd.claims }) === intentDigest({ value: claims }) &&
      claims.issuer_key_id === pins.keyId && claims.credential_type === row.signedType && claims.credential_digest === badge.credentialDigest);
    const until = Math.min(lease, cmd.until * 1000, badge.expiresAt * 1000, requirement.validUntil * 1000);
    // One child, one operation, one signature.
    check(until > at && ports.consume('estate-child:' + mandateRef, 'estate-issue:' + order.operation));
    const minted = await stages.time('release', () => authority.mint(pins.subject, until, { ...claims } as Record<string, string>));
    check(minted.expiresAt <= until && ports.now() < minted.expiresAt);
    const message = bytes(prepared.input);
    const signature = await stages.time('key_service', () => issuing({ tenantId, keyId: type.akcsKeyId, bytes: message, evidenceToken: minted.token, audience: pins.keyId, workload: ports.workload }));
    // The answer is the pinned facet key's signature over exactly this input, or it is not returned.
    const key = await crypto.subtle.importKey('jwk', type.badge.publicKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    check(signature.length === 64 && await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Uint8Array.from(signature), message));
    return { signature: Buffer.from(signature).toString('base64url') };
  };
}
