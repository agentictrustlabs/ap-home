// Private issuer-side endpoint consumed by issuerGrant. Run outside Home and
// the evidence authority. The approver reads estate data under its own identity.
import { timingSafeEqual } from 'node:crypto';
import { intentDigest } from '@agenticprimitives/delegation';
import { sha256, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { privateCredentialJson } from '../private-credential-service.js';
import { authorityConfig, issueIntent, type AuthorityConfig } from './authority.js';
import type { EstateBadgeOrder } from './client.js';
import {
  checkEstateBadge, estateBadgeOrder, type ApprovedEstateBadge, type EstateConnection,
} from './estate-badge.js';

export interface EstateApproverPorts {
  /** Only this additional, independent caller can ask for a mandate. */
  caller: { tokenHash: Hex; validFrom: number; expiresAt: number };
  origin: string;
  config(): AuthorityConfig;
  now(): number;
  /** Recheck current roster acceptance and custody for the original connection.
   * Its observedAt and expiresAt are fixed Unix seconds, never refreshed by a read. */
  readConnection(order: EstateBadgeOrder): Promise<EstateConnection | null>;
  /** Resolve the issuer's status reservation by operation, current facet and
   * type profile, then buildEstateMembership from those authoritative records. */
  readApprovedBadge(order: EstateBadgeOrder): Promise<ApprovedEstateBadge | null>;
  accredited(input: { issuer: string; typeId: string; definitionDigest: Hex; now: number }): Promise<boolean>;
  /** Resolve the same signed credential.issue mandate on each live check.
   * The issuer's custodian uses unsignedIssueGrant with this credentialDigest.
   * The evidence authority verifies the signature, scope and current standing. */
  mandate(input: { id: Hex; actor: Address; order: EstateBadgeOrder; credentialDigest: Hex }): Promise<unknown>;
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
    try {
      const token = /^Bearer ([\w-]{43,256})$/.exec(request.headers.get('authorization') ?? '')?.[1];
      if (request.url !== origin + '/v1/credential-issue-grants' || request.method !== 'POST' ||
          ['cookie', 'origin', 'sec-fetch-site'].some(name => request.headers.has(name)) ||
          !token || !timingSafeEqual(Buffer.from(caller.tokenHash), Buffer.from(sha256(new TextEncoder().encode(token)))))
        throw Error();
      const config = authorityConfig.parse(ports.config());
      const snapshot = intentDigest(config);
      const { id, intent } = proposal.parse(await privateCredentialJson(request, 8192));
      const { actor, request: order } = intent;
      if (id !== intentDigest(intent) || id !== intentDigest(issueIntent(config, actor, order)) ||
          actor === order.subject || actor === order.member || order.member === order.subject ||
          config.callers.some(c => c.tokenHash === caller.tokenHash)) throw Error();
      const facets = config.facets.filter(f => f.actor === actor && f.subject === order.subject &&
        f.kind === order.kind && f.credentialType === order.credentialType &&
        f.keyId === order.keyId && f.akcsKeyId === order.akcsKeyId);
      const pins = facets[0]?.badge;
      if (facets.length !== 1 || !pins) throw Error();
      const start = ports.now();
      function current() {
        const at = ports.now();
        if (!Number.isSafeInteger(at) || at < start || at - start >= 4 || at < caller.validFrom || at >= caller.expiresAt ||
            !config.callers.some(c => c.actor === actor && c.role === 'issuer' && c.validFrom <= at && at < c.expiresAt) ||
            snapshot !== intentDigest(authorityConfig.parse(ports.config()))) throw Error();
        return at;
      }
      current();
      const [connection, badge] = await Promise.all([ports.readConnection(order), ports.readApprovedBadge(order)]);
      const approval = structuredClone({ connection, badge });
      const { credentialDigest, expiresAt } = checkEstateBadge(order, config.chainId, pins, approval, current());
      const authorized = await ports.accredited({
        issuer: 'eip155:' + config.chainId + ':' + order.subject, typeId: order.credentialType,
        definitionDigest: pins.definitionDigest, now: current(),
      });
      if (authorized !== true || current() >= expiresAt) throw Error();
      const bound = intentDigest(issueIntent(config, actor, order, credentialDigest));
      const wire = await ports.mandate({ id: bound, actor, order, credentialDigest });
      if (!wire || current() >= expiresAt) throw Error();
      return Response.json({ id, wire, approval }, { headers });
    } catch {
      return Response.json({ error: 'issuer_grant_denied' }, { status: 403, headers });
    }
  };
}
