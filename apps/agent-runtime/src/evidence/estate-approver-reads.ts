// THE APPROVER'S TWO READS over the issuer host's records (estate-approver.ts `readConnection`, `readApprovedBadge`).
// Pure over its ports, so the approver Worker (estate-approver-worker.ts, over the vault host's RPC) and a local run
// (scripts/lib/estate-membership-host.mts, over the host in process) use the same code.
//
//   readConnection      the kept observation, plus the approver's OWN check of the kept evidence now, by the row the
//                       order names: its own custody read of the kept credential (member), or its own verification of
//                       the kept mailbox receipt against its own pinned key and its own single-use ledger (email).
//                       It hands the evidence on (the credential, or the receipt) so the authority checks it again.
//   readApprovedBadge   the badge rebuilt from the issuer vault with the facet the approver resolved itself.
import type { VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import { estateCredentialTypeById, type EstateEvidence, type EstateEvidencePorts } from '../estate-credential-types.js';
import type { EstateBadgeOrder } from './client.js';
import type { EstateApproverJudgement } from './estate-approver.js';
import type { ApprovedEstateBadge } from './estate-badge.js';

/** The issuer host's two answers for the approver (apps/vault `estateMembershipHost`; over RPC,
 *  `EstateMembershipHost.kept(operation, token)` and `.approvedBadge(operation, facet, token)`). */
export interface ApproverHost {
  kept(operation: `0x${string}`): Promise<{
    type: string;
    connection: { estate: string; chainId: number; member: string; operation: string; observedAt: number; expiresAt: number };
    evidence: { kind: string; custody?: unknown; receipt?: unknown };
  } | null>;
  approvedBadge(operation: `0x${string}`, facet: VcJwtIssuerFacet): Promise<ApprovedEstateBadge | null>;
}
export interface ApproverReads {
  /** The approver's own custody read (operator-chain.ts `custodyAtVerifiedHead`). Absent, a member order is not approved. */
  custodies?: EstateEvidencePorts['custodies'];
  /** The approver's own mailbox pins, verifier and ledger. Absent, an Email Verified order is not approved. */
  mailbox?: EstateEvidencePorts['mailbox'];
  /** Unix seconds; the approver's clock. */
  now?(): number;
  /** The issuer's vc+jwt facet as it is live on chain now, resolved by the approver itself; null when it is not. */
  facet(order: EstateBadgeOrder): Promise<VcJwtIssuerFacet | null>;
}

export function estateApproverReads(host: ApproverHost, reads: ApproverReads): Pick<EstateApproverJudgement, 'readConnection' | 'readApprovedBadge'> {
  return {
    async readConnection(order) {
      const kept = await host.kept(order.operation as `0x${string}`);
      const row = estateCredentialTypeById(order.credentialType);
      // The order names a row; the kept issuance must be that row's, for that member.
      if (!kept || !row || kept.type !== row.key || kept.connection.member !== order.member) return null;
      const { connection } = kept;
      const evidence = kept.evidence as EstateEvidence;
      const held = await row.evidence({ estate: connection.estate, chainId: connection.chainId, member: connection.member,
        operation: connection.operation, observedAt: connection.observedAt, evidence }, {
        now: reads.now ?? (() => Math.floor(Date.now() / 1000)),
        ...(reads.custodies ? { custodies: reads.custodies } : {}),
        ...(reads.mailbox ? { mailbox: reads.mailbox } : {}),
      }) === true;
      // Under each rule acceptance IS the evidence, so one check answers both. `false` is denied by checkEstateBadge.
      return evidence.kind === 'custody-session' ? { ...connection, accepted: held, custody: held, credential: evidence.custody }
        : { ...connection, accepted: held, mailbox: held, receipt: evidence.receipt };
    },
    async readApprovedBadge(order) {
      const live = await reads.facet(order);
      if (!live) return null;
      // The facet's public fields and no other (`ApprovedEstateBadge.facet`). The facet read from the chain is the
      // whole signed document (`type`, `validFrom`, ...); `checkEstateBadge` accepts exactly these five, here and at
      // the authority, so an unprojected facet was refused by its shape on every approval.
      const { subjectAgent, keyId, suite, publicKeyJwk, credentialTypes } = live;
      return host.approvedBadge(order.operation as `0x${string}`, { subjectAgent, keyId, suite,
        ...(publicKeyJwk ? { publicKeyJwk: { ...publicKeyJwk } } : {}), ...(credentialTypes ? { credentialTypes: [...credentialTypes] } : {}) });
    },
  };
}
