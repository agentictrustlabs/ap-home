// Private issuer-side endpoint consumed by issuerGrant. Run outside Home and
// the evidence authority. The approver reads estate data under its own identity.
import { timingSafeEqual } from 'node:crypto';
import { intentDigest, type IssuanceStepV1 } from '@agenticprimitives/delegation';
import { sha256, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { privateCredentialJson } from '../private-credential-service.js';
import { authorityConfig, issueIntent, type AuthorityConfig } from './authority.js';
import { estateCredentialTypeById } from '../estate-credential-types.js';
import type { EstateBadgeOrder } from './client.js';
import { stageClock, type StageClock } from './stage-clock.js';
import {
  checkEstateBadge, estateBadgeOrder, type ApprovedEstateBadge, type EstateConnection,
} from './estate-badge.js';

/** What ONE approval reads, over one view of the chain. Made at the start of the approval and dropped after it. */
export interface EstateApproverJudgement {
  /** Recheck current roster acceptance and custody for the original connection.
   * Its observedAt and expiresAt are fixed Unix seconds, never refreshed by a read. */
  readConnection(order: EstateBadgeOrder): Promise<EstateConnection | null>;
  /** Resolve the issuer's status reservation by operation, current facet and
   * type profile, then buildEstateMembership from those authoritative records. */
  readApprovedBadge(order: EstateBadgeOrder): Promise<ApprovedEstateBadge | null>;
  /** After both reads: is the one verified head they were made at still canonical? Absent when the reads name no
   *  shared head. Nothing is approved until it is true. */
  settled?(): Promise<boolean>;
}

export interface EstateApproverPorts {
  /** Only this additional, independent caller can ask for a mandate. */
  caller: { tokenHash: Hex; validFrom: number; expiresAt: number };
  origin: string;
  config(): AuthorityConfig;
  now(): number;
  /** Called once per approval. */
  judgement(stages: StageClock): EstateApproverJudgement;
  accredited(input: { issuer: string; typeId: string; definitionDigest: Hex; now: number }): Promise<boolean>;
  /**
   * THE MANDATE FOR THIS CREDENTIAL (Ring 0 spec 465 §6.2.3): the child of the estate's standing wire, from the
   * approver key to the issuer actor, bound to `step.credentialDigest` for at most 300 seconds, with the standing
   * wire it descends from. The same child on every read of the same issuance (the authority reads three times).
   * Null when there is no standing wire, it does not cover this step, or the approver key cannot sign.
   * The evidence authority verifies both wires against its own pins and the chain.
   */
  mandate(input: { actor: Address; order: EstateBadgeOrder; step: IssuanceStepV1; now: number }): Promise<{ wire: unknown; standing: unknown } | null>;
}

const proposal = z.strictObject({
  id: z.string(),
  intent: z.strictObject({
    type: z.literal('CredentialEvidenceOrderV1'), chainId: z.number().int(), tenantId: z.string(),
    issuer: z.string(), audience: z.string(), actor: z.string().regex(/^0x[0-9a-f]{40}$/).transform(v => v as Address),
    request: estateBadgeOrder,
  }),
});
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export function createEstateBadgeApprover(ports: EstateApproverPorts) {
  const { origin, caller } = ports;
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin ||
      !/^0x[0-9a-f]{64}$/.test(caller.tokenHash) || !Number.isSafeInteger(caller.validFrom) ||
      !Number.isSafeInteger(caller.expiresAt) || caller.validFrom >= caller.expiresAt) throw Error('invalid_approver_config');
  return async function approve(request: Request): Promise<Response> {
    // Which check refused, for the operator's log: a fixed word. The answer stays the one 403.
    let stage = 'caller', ok = false;
    const stages = stageClock('approver');
    try {
      const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('authorization') ?? '')?.[1];
      if (request.url !== origin + '/v1/credential-issue-grants' || request.method !== 'POST' ||
          ['cookie', 'origin', 'sec-fetch-site'].some(name => request.headers.has(name)) ||
          !token || !timingSafeEqual(Buffer.from(caller.tokenHash), Buffer.from(sha256(new TextEncoder().encode(token)))))
        throw Error();
      stage = 'proposal';
      const config = authorityConfig.parse(ports.config());
      const snapshot = intentDigest(config);
      const { id, intent } = proposal.parse(await privateCredentialJson(request, 8192));
      const { actor, request: order } = intent;
      if (id !== intentDigest(intent) || id !== intentDigest(issueIntent(config, actor, order)) ||
          actor === order.subject || actor === order.member || order.member === order.subject ||
          config.callers.some(c => c.tokenHash === caller.tokenHash)) throw Error();
      const facets = config.facets.filter(f => f.actor === actor && f.subject === order.subject &&
        f.kind === order.kind && f.credentialType === order.credentialType && f.profile === order.profile &&
        f.keyId === order.keyId && f.akcsKeyId === order.akcsKeyId);
      const pins = facets[0]?.badge;
      if (facets.length !== 1 || !pins) throw Error();
      const start = ports.now();
      function current() {
        const at = ports.now();
        // One approval reads the issuer vault, the chain and the accreditation service, and may sign once.
        if (!Number.isSafeInteger(at) || at < start || at - start >= 8 || at < caller.validFrom || at >= caller.expiresAt ||
            !config.callers.some(c => c.actor === actor && c.role === 'issuer' && c.validFrom <= at && at < c.expiresAt) ||
            snapshot !== intentDigest(authorityConfig.parse(ports.config()))) throw Error();
        return at;
      }
      stage = 'window';
      current();
      stage = 'read';
      // Three questions that do not depend on each other, asked together: the kept record with its evidence, the badge
      // under the live facet, and the accreditation. The accreditation's answer is only read in its own place below,
      // after the badge has passed, so what refuses and in which order is unchanged.
      const accreditation = stages.time('accreditation', () => ports.accredited({
        issuer: 'eip155:' + config.chainId + ':' + order.subject, typeId: order.credentialType,
        definitionDigest: pins.definitionDigest, now: start,
      }));
      accreditation.catch(() => undefined);
      const judgement = ports.judgement(stages);
      const [connection, badge] = await Promise.all([
        stages.time('connection', () => judgement.readConnection(order)).catch((e) => { stage = 'read_connection'; throw e; }),
        stages.time('badge', () => judgement.readApprovedBadge(order)).catch((e) => { stage = 'read_badge'; throw e; })]);
      // Named apart, for the log only: `checkEstateBadge` refuses each of these by its shape check.
      stage = !connection ? 'no_connection' : !badge ? 'no_badge' : (connection as { accepted?: unknown }).accepted !== true ? 'evidence_not_accepted' : 'badge';
      const approval = structuredClone({ connection, badge });
      const { credentialDigest, expiresAt } = checkEstateBadge(order, config.chainId, pins, approval, current());
      // The exit comparison of the one head both reads were made at.
      stage = 'head';
      if (judgement.settled && await judgement.settled() !== true) throw Error('head_not_canonical');
      stage = 'accreditation';
      const authorized = await accreditation;
      if (authorized !== true || current() >= expiresAt) throw Error();
      const row = estateCredentialTypeById(order.credentialType, order.profile);
      if (!row) throw Error();
      // What the child is bound to: this credential, under the pinned type and policy, this facet, the evidence
      // audience and the row's rule. The authority builds the same step from its own pins.
      const step: IssuanceStepV1 = {
        credentialDigest, credentialTypeDigest: pins.definitionDigest, policyDigest: pins.policyDigest,
        issuerKeyId: order.keyId, audience: config.audience, ruleId: row.ruleId,
      };
      stage = 'mandate';
      const chain = await stages.time('mandate', () => ports.mandate({ actor, order, step, now: current() }));
      if (!chain?.wire || !chain.standing || current() >= expiresAt) throw Error();
      ok = true;
      return Response.json({ id, wire: chain.wire, standing: chain.standing, approval }, { headers });
    } catch (e) {
      console.warn(JSON.stringify({ kind: 'estate_approver_refused', stage,
        ...(e instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(e.message) ? { error: e.message } : {}),
        // A shape refusal: the field names and the kind of mismatch, never a value.
        ...(Array.isArray((e as { issues?: unknown })?.issues) ? { shape: ((e as { issues: Array<{ path?: unknown[]; code?: unknown }> }).issues)
          .slice(0, 8).map((i) => (Array.isArray(i.path) ? i.path.filter((k) => typeof k === 'string' || typeof k === 'number').join('.') : '') + ':' + String(i.code).slice(0, 32)) } : {}) }));
      return Response.json({ error: 'issuer_grant_denied' }, { status: 403, headers });
    } finally {
      stages.end(ok);
    }
  };
}
