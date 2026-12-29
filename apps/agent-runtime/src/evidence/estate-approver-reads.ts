// THE APPROVER'S TWO READS over the issuer host's records (estate-approver.ts `readConnection`, `readApprovedBadge`).
// Pure over its ports, so the approver Worker (estate-approver-worker.ts, over the vault host's RPC) and a local run
// (scripts/lib/estate-membership-host.mts, over the host in process) use the same code.
//
//   readConnection      the kept observation, plus the approver's OWN check of the kept evidence now, by the row the
//                       order names: its own custody read of the kept credential (member), or its own verification of
//                       the kept mailbox receipt against its own pinned key and its own single-use ledger (email).
//                       It hands the evidence on (the credential, or the receipt) so the authority checks it again.
//   readApprovedBadge   the badge the host rebuilt from the same kept record, with the facet the approver resolved
//                       itself. ONE READING OF THE RECORD per approval answers both (spec 466 L57): the observation
//                       and the badge cannot come from two different moments, and neither waits for the other's reads.
import type { VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import { estateCredentialTypeById, type EstateEvidence, type EstateEvidencePorts } from '../estate-credential-types.js';
import type { EstateBadgeOrder } from './client.js';
import type { EstateApproverJudgement } from './estate-approver.js';
import type { ApprovedEstateBadge } from './estate-badge.js';

/** The issuer host's answer for the approver (apps/vault `estateMembershipHost`; over RPC,
 *  `EstateMembershipHost.kept(operation, token)`): the kept observation, its evidence, and its badge without a facet. */
export interface ApproverHost {
  kept(operation: `0x${string}`): Promise<{
    type: string;
    connection: { estate: string; chainId: number; member: string; operation: string; observedAt: number; expiresAt: number };
    evidence: { kind: string; custody?: unknown; receipt?: unknown };
    badge: Omit<ApprovedEstateBadge, 'facet'>;
  } | null>;
}
export interface ApproverReads {
  /** The approver's own custody read (operator-chain.ts `custodyAtVerifiedHead`). Absent, a member order is not approved. */
  custodies?: EstateEvidencePorts['custodies'];
  /** The approver's own mailbox pins, verifier and ledger. Absent, an Email Verified order is not approved. */
  mailbox?: EstateEvidencePorts['mailbox'];
  reserved?: EstateEvidencePorts['reserved'];
  /** The approver's own reading of the estate's registry. Absent, a Name Registered order is not approved. */
  ownsName?: EstateEvidencePorts['ownsName'];
  /** Unix seconds; the approver's clock. */
  now?(): number;
  /** The issuer's vc+jwt facet as it is live on chain now, resolved by the approver itself; null when it is not. */
  facet(order: EstateBadgeOrder): Promise<VcJwtIssuerFacet | null>;
}

export function estateApproverReads(host: ApproverHost, reads: ApproverReads): Pick<EstateApproverJudgement, 'readConnection' | 'readApprovedBadge'> {
  // Made once per approval (`EstateApproverPorts.judgement`) and dropped with it, so this remembers nothing longer.
  let reading: { operation: string; kept: ReturnType<ApproverHost['kept']> } | undefined;
  const readKept = (order: EstateBadgeOrder) => {
    if (reading?.operation !== order.operation) reading = { operation: order.operation, kept: host.kept(order.operation as `0x${string}`) };
    return reading.kept;
  };
  return {
    async readConnection(order) {
      const kept = await readKept(order);
      const row = estateCredentialTypeById(order.credentialType, order.profile);
      // The order names a row; the kept issuance must be that row's, for that member.
      if (!kept || !row || kept.type !== row.key || kept.connection.member !== order.member) return null;
      const { connection } = kept;
      const evidence = kept.evidence as EstateEvidence;
      const held = await row.evidence({ estate: connection.estate, chainId: connection.chainId, member: connection.member,
        operation: connection.operation, observedAt: connection.observedAt, evidence }, {
        now: reads.now ?? (() => Math.floor(Date.now() / 1000)),
        ...(reads.custodies ? { custodies: reads.custodies } : {}),
        ...(reads.mailbox ? { mailbox: reads.mailbox } : {}),
        ...(reads.reserved ? { reserved: reads.reserved } : {}),
        ...(reads.ownsName ? { ownsName: reads.ownsName } : {}),
      }) === true;
      // Under each rule acceptance IS the evidence, so one check answers both. `false` is denied by checkEstateBadge.
      return evidence.kind === 'custody-session' ? { ...connection, accepted: held, custody: held, credential: evidence.custody }
        : evidence.kind === 'reserved-session' ? { ...connection, accepted: held, reserved: held, receipt: evidence.receipt }
        : evidence.kind === 'name-ownership' ? { ...connection, accepted: held, registered: held, receipt: evidence.receipt }
        : { ...connection, accepted: held, mailbox: held, receipt: evidence.receipt };
    },
    async readApprovedBadge(order) {
      const [kept, live] = await Promise.all([readKept(order), reads.facet(order)]);
      if (!kept?.badge || !live) return null;
      const { credential, definition, policy, reservation } = kept.badge;
      // The facet's public fields and no other (`ApprovedEstateBadge.facet`). The facet read from the chain is the
      // whole signed document (`type`, `validFrom`, ...); `checkEstateBadge` accepts exactly these five, here and at
      // the authority, so an unprojected facet was refused by its shape on every approval.
      const { subjectAgent, keyId, suite, publicKeyJwk, credentialTypes } = live;
      return { credential, definition, policy, reservation, facet: { subjectAgent, keyId, suite,
        ...(publicKeyJwk ? { publicKeyJwk: { ...publicKeyJwk } } : {}), ...(credentialTypes ? { credentialTypes: [...credentialTypes] } : {}) } as VcJwtIssuerFacet };
    },
  };
}
