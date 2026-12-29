// Spec 470. The church authorizes one private issuance key, type, rule and audience.
// A steward's delegation and the device's per-credential grant are separate checks.
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type Hex, type Address } from 'viem';
import { approvedHashKey, approvedHashRegistryAbi } from '@agenticprimitives/agent-account';
import { custodyEpochAbi, isRevokedAbi } from '@agenticprimitives/chain-state-viem';
import {
  DEFAULT_SUBSET_HANDLERS, ISSUANCE_RAR_TYPE, createIssuanceRelease, issuanceTypeToken, readGrant, readMandate,
  type Delegation, type IssuanceStepV1, type MandateUseLedger,
} from '@agenticprimitives/delegation';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import {
  accountCredentialBody, accountDigest, accountProofDigest, accountProofTypedData, parseDidPkhEip155,
} from '@agenticprimitives/verifiable-credentials/account';
import { authorityConfig, wire } from './evidence/authority.js';
import { liveChecksOver, type BlockClient } from './evidence/chain.js';
import { parseIssuanceStanding } from './evidence/issuance-standing.js';
import { parseMembershipOrder } from './organization-member-authority.js';
import { membershipDigest, membershipScope } from './organization-member-profile.js';
import { agreement, pilot } from './organization-member-providers.js';
import {
  membershipAllocationSchema, membershipReceiptSchema, membershipReservationSchema,
  type MembershipSigningPorts, type MembershipSigningRequest, type MembershipSigningReceipt,
} from './organization-member-signing.js';

const ruleId = 'organization-membership-v1';
const address = z.string().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/).transform(x => x as Address);
const settings = z.strictObject({
  type: z.literal('ap.organization-member-custody.v1'), pilotDigest: membershipDigest,
  custodyEpoch: z.int().nonnegative(), actor: address, approver: address, tenantId: z.string().regex(/^[\w.:-]{1,200}$/),
  issuerKeyId: z.string().regex(/^issuer-key:account:organization:[\w.-]{1,140}$/),
  audience: z.string().min(1).max(256), approvedHashRegistry: address, validator: address,
  townEpoch: z.string().min(1).max(128), genesisHash: membershipDigest,
  enforcers: authorityConfig.shape.enforcers, standing: z.unknown(),
});
const single = (v: unknown, expected: string) => v === JSON.stringify([expected]);
const refuse = (): never => { throw Error('membership_custody_refused'); };

export function membershipCustodySettings(pilotText: string, grantText: string) {
  try {
    const s = pilot.parse(JSON.parse(pilotText)), config = settings.parse(JSON.parse(grantText));
    const { audience, issuerKeyId, actor, approver, enforcers } = config;
    const installed = parseIssuanceStanding(config.standing);
    const standing = wire.parse(installed.wire) as Delegation;
    const grants = readGrant(standing, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS);
    const type = issuanceTypeToken({ credentialTypeDigest: s.definitionDigest, policyDigest: s.policyDigest });
    if (s.validFrom >= s.validUntil || config.pilotDigest !== accountDigest(s) || installed.chainId !== s.chainId ||
        installed.delegationManager.toLowerCase() !== enforcers.delegationManager ||
        accountDigest(installed.enforcers) !== accountDigest(enforcers) ||
        standing.delegator !== s.org || standing.delegate !== approver || new Set([actor, approver, s.org]).size !== 3 ||
        !grants?.validAfter || Math.min(s.validUntil, grants.validUntil) <= Math.max(s.validFrom, grants.validAfter) ||
        !single(grants.limits?.types, type) || !single(grants.limits?.issuerKeyIds, issuerKeyId) ||
        !single(grants.limits?.audiences, audience) || !single(grants.limits?.ruleIds, ruleId)) return refuse();
    const organization = 'eip155:' + s.chainId + ':' + s.org;
    const { standing: _, ...pins } = config;
    return { ...pins, s, standing, standingHash: installed.ref, organization, issuer: 'did:pkh:' + organization,
      validFrom: Math.max(s.validFrom, grants.validAfter), validUntil: Math.min(s.validUntil, grants.validUntil) };
  } catch { throw Error('membership_custody_unconfigured'); }
}

export interface MembershipCustodyPorts extends Pick<MembershipSigningPorts, 'now' | 'allocation' | 'revalidate' | 'claims'> {
  uses: MandateUseLedger;
  /** Fresh verified block on this service's own pinned installation, including chain and genesis. */
  head(): Promise<BlockClient & { stillCanonical(): Promise<boolean> }>;
  /** Independently approved child of the installed church issuance grant, bound to this body. */
  grant(request: MembershipSigningRequest, step: IssuanceStepV1): Promise<unknown>;
  /** A protected device which enforces its grant and deadline and durably binds each
   * operation to the exact digest before signing. It owns the recoverable receipt. */
  device: {
    lookup(issuerKeyId: string, operation: Hex): Promise<MembershipSigningReceipt>;
    submit(issuerKeyId: string, request: MembershipSigningRequest, mandate: Delegation): Promise<MembershipSigningReceipt>;
  };
}

export function createMembershipCustody(c: ReturnType<typeof membershipCustodySettings>,
  p: MembershipCustodyPorts): MembershipSigningPorts['custody'] {
  const { s, standingHash, standing, issuer, actor, approver, enforcers, issuerKeyId, audience, custodyEpoch } = c;
  const live = (t: number) => Number.isSafeInteger(t) && c.validFrom <= t && t < c.validUntil;
  const read = async () => {
    const client = await p.head();
    const at = Number(client.block.timestamp), t = p.now();
    if (!live(t) || !Number.isSafeInteger(at) || client.chainId !== s.chainId || t < at || t - at > s.maxHeadAgeSeconds) return refuse();
    const [epoch, approved, revoked] = await Promise.all([
      client.readContract({ address: s.org, abi: custodyEpochAbi, functionName: 'custodyEpoch' }),
      client.readContract({ address: c.approvedHashRegistry, abi: approvedHashRegistryAbi, functionName: 'isApproved',
        args: [s.org, approvedHashKey(standingHash, BigInt(custodyEpoch))] }),
      client.readContract({ address: enforcers.delegationManager, abi: isRevokedAbi, functionName: 'isRevoked', args: [standingHash] }),
    ]);
    if (epoch !== BigInt(custodyEpoch) || approved !== true || revoked !== false) return refuse();
    return client;
  };

  async function inspect(input: MembershipSigningRequest) {
    const order = parseMembershipOrder(input.order, s.chainId, s.org, p.now());
    if (!order || order.issuer !== issuer || order.definitionDigest !== s.definitionDigest ||
        order.policyDigest !== s.policyDigest || order.agreementDigest !== s.agreementDigest ||
        input.operation !== accountDigest({ purpose: 'ap.organization-member-signing.v1', reservation: order.reservation })) return refuse();
    const who = parseDidPkhEip155(order.subject)?.address;
    if (!who || who === order.steward || !s.participants.includes(accountDigest(membershipScope(s.chainId, s.org, who, s.profile))) ||
        [who, order.steward].some(x => x === actor || x === approver)) return refuse();
    const [approval, claims] = await Promise.all([p.revalidate(order), p.claims(order)]);
    const { reservation, bindingDigest, slots, freshUntil } = membershipReservationSchema.parse(approval);
    if (order.reservation !== reservation || order.bindingDigest !== bindingDigest ||
        claims?.organization !== order.organization || claims.member !== true) return refuse();
    const { handles } = membershipAllocationSchema.parse(await p.allocation({ reservation, bindingDigest, slots }));
    if (handles.suspension === handles.revocation) return refuse();
    const body = accountCredentialBody({ issuer, subject: order.subject, definitionDigest: s.definitionDigest,
      agreement: agreement(s, order.organization), validFrom: order.credentialValidFrom, validUntil: order.credentialValidUntil,
      claims: { organization: order.organization, member: true } });
    // Random references are the only signer-selected values. The core parser checks their shape.
    body.id = input.body.id;
    for (const i of [0, 1] as const) {
      body.credentialStatus[i].id = input.body.credentialStatus[i].id;
      body.credentialStatus[i].handle = i === 0 ? handles.revocation : handles.suspension;
    }
    const typed = accountProofTypedData('ApCredentialV1', body, { signer: issuer, agreementDigest: s.agreementDigest }, custodyEpoch);
    const digest = accountProofDigest(typed);
    if (input.digest !== digest || !isDeepStrictEqual(input.typed, typed) || !isDeepStrictEqual(input.body, body) ||
        !Number.isSafeInteger(input.deadline)) return refuse();
    const deadline = Math.min(input.deadline, freshUntil, order.freshUntil, order.credentialValidUntil,
      order.credentialValidFrom + s.maxAnchorDelaySeconds + 1, c.validUntil);
    if (!live(p.now()) || p.now() >= deadline) return refuse();
    const step = { credentialDigest: credentialDigestOf(body), credentialTypeDigest: s.definitionDigest,
      policyDigest: s.policyDigest, issuerKeyId, audience, ruleId };
    return { request: { order, body, typed, digest, operation: input.operation, deadline }, step };
  }
  async function judge(input: MembershipSigningRequest, previous?: Delegation) {
    const { request, step } = await inspect(input);
    const mandate = previous ?? wire.parse(await p.grant(structuredClone(request), structuredClone(step))) as Delegation;
    const child = readMandate(mandate, ISSUANCE_RAR_TYPE, enforcers, DEFAULT_SUBSET_HANDLERS);
    if (!child) return refuse();
    request.deadline = Math.min(request.deadline, child.validUntil);
    const head = await read();
    const effective = () => live(p.now()) && p.now() < request.deadline &&
      p.now() >= Number(head.block.timestamp) && p.now() - Number(head.block.timestamp) <= s.maxHeadAgeSeconds;
    const checks = liveChecksOver({ chainId: s.chainId, enforcers, tenantId: c.tenantId }, c.validator, 'issuer', head);
    const result = await createIssuanceRelease({
      issuer: s.org as Address, actor, pins: { standingHash, approver }, standing, mandate, enforcers, checks, now: p.now,
      holder: request.operation,
      uses: { ...p.uses, claim: async use => effective() && await head.stillCanonical() && p.uses.claim(use) },
    }).judge(step);
    if (result.decision !== 'allow' || result.obligations.length || !await head.stillCanonical() || !effective()) return refuse();
    // The private approver or chain reads can outlast a withdrawal. Refresh both sides
    // and the protected allocation after these reads, before crossing the device boundary.
    const latest = await inspect(request);
    if (!effective()) return refuse();
    return { request: latest.request, mandate };
  }
  const denied = { state: 'refused' } as const;
  return {
    async epoch(id) {
      try {
        return id === issuer && await (await read()).stillCanonical() && live(p.now()) ? custodyEpoch : null;
      } catch { return null; }
    },
    async lookup(operation, input) {
      try {
        if (input.operation !== operation || !live(p.now())) return denied;
        const { request } = await inspect(structuredClone(input));
        const receipt = membershipReceiptSchema.parse(await p.device.lookup(issuerKeyId, operation));
        if (receipt.state !== 'signed') return receipt;
        if (receipt.digest !== request.digest) return denied;
        await judge(request);
        return receipt;
      } catch { return denied; }
    },
    async submit(input) {
      try {
        const { request, mandate } = await judge(structuredClone(input));
        const result = membershipReceiptSchema.parse(await p.device.submit(issuerKeyId, structuredClone(request), structuredClone(mandate)));
        if (result.state === 'pending') return result;
        if (result.state !== 'signed' || result.digest !== request.digest) return denied;
        await judge(request, mandate);
        return result;
      } catch { return denied; }
    },
  };
}

// The key device owns effect deduplication. A mandate use can only be rechecked for the
// same operation and the same child. A second child cannot reopen a spent operation.
export function membershipGrantLedger(sql: import('./organization-member-sql.js').MembershipSql): MandateUseLedger {
  sql.exec(`CREATE TABLE IF NOT EXISTS membership_grant_uses (
    operation TEXT PRIMARY KEY, mandate TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL
  ) STRICT`);
  const unsupported = async (): Promise<never> => { throw Error('membership_device_required'); };
  return {
    async claim({ mandateRef, stepNonce, holder }) {
      return sql.transaction(() => {
        sql.exec('INSERT INTO membership_grant_uses(operation,mandate,nonce) VALUES(?,?,?) ON CONFLICT DO NOTHING',
          holder, mandateRef, stepNonce);
        const row = sql.exec('SELECT mandate,nonce FROM membership_grant_uses WHERE operation=?', holder)[0];
        return row?.mandate === mandateRef && row.nonce === stepNonce;
      });
    },
    begin: unsupported, complete: unsupported, release: unsupported,
  };
}
