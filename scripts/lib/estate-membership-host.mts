// Managed operator host only: the Node parts of the estate issuer's harness. The harness itself, the member rule and
// the transaction ceremony are apps/vault/src/estate-membership-host.ts (pure over their ports, and the same code the
// vault Worker composes); they are re-exported here so the build scripts and their tests keep one import.
//
// What stays here is what needs a Node process: the wall-clock timer, the loopback listener and the approver's reads
// (which use the runtime's standing module). Ring 0 spec 465 §6.2.3 runs the host as a Worker with a Durable Object
// alarm (apps/vault/src/estate-issuer-worker.ts); these remain for a local run and for the tests.
import { createServer } from 'node:http';
import type { VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import type { Address } from 'viem';
import { credentialCustodies, type ActorCredential } from '../../apps/agent-runtime/src/stands-for.ts';
import { createEstateBadgeApprover, type EstateApproverPorts } from '../../apps/agent-runtime/src/evidence/estate-approver.ts';
import type { EstateBadgeOrder } from '../../apps/agent-runtime/src/evidence/client.ts';
import { estateCredentialTypeById, type EstateEvidencePorts, type MembershipCustody } from '../../apps/agent-runtime/src/estate-credential-types.ts';
import { estateMembershipHost, type CustodyReader } from '../../apps/vault/src/estate-membership-host.ts';
import { MAX_TICK_MS } from '../../apps/vault/src/issuer-publication-clock.ts';

export { custodyReader, entryPointNonce, estateMembershipHost, memberCustodyRule, statusSubmission,
  type CustodyReader, type MembershipHostAuthority } from '../../apps/vault/src/estate-membership-host.ts';

/**
 * The host's timer for `publication.tick()`. It fires on the wall clock at every multiple of `everyMs` (so the times
 * are fixed and do not drift with how long a tick took), never in response to a request, and one tick at a time.
 * `everyMs` must be under 180 seconds: the observer keeps one reading that long and its witness lives 300 seconds, so
 * a slower clock leaves stretches in which nothing can be delivered. The deployed clock is the vault Worker's Durable
 * Object (apps/vault/src/issuer-publication-clock.ts); this timer is for a local host. Publications themselves happen once per `periodMs` of the host authority. Returns the stop function.
 */
export function publicationClock(publication: { tick(): Promise<unknown> }, everyMs: number, now: () => number = Date.now) {
  if (!Number.isSafeInteger(everyMs) || everyMs < 1000 || everyMs >= MAX_TICK_MS) throw Error('publication_clock_invalid');
  let timer: ReturnType<typeof setTimeout> | undefined, stopped = false, running = false;
  const arm = () => { if (!stopped) timer = setTimeout(fire, everyMs - (now() % everyMs)); };
  const fire = async () => {
    if (!running) {
      running = true;
      try { await publication.tick(); } catch { /* the next fixed time resumes; nothing about a tick is logged */ }
      running = false;
    }
    arm();
  };
  arm();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

/**
 * The independent approver over this host's records (evidence/estate-approver.ts), on its own private endpoint.
 * `readConnection` is the kept observation plus the approver's OWN check of the kept evidence now, by the row the
 * order names: its own custody read of the kept credential (member), or its own verification of the kept mailbox
 * receipt against its own pinned key and its own single-use ledger (email).
 * `readApprovedBadge` is the badge rebuilt from the issuer vault with the facet the approver resolved. The caller pin,
 * the authority config, the accreditation read and the signed mandate stay the operator's ports.
 */
type ApproverReads = {
  custody: CustodyReader;
  /** The approver's own mailbox pins, verifier and ledger. Absent, an Email Verified order is not approved. */
  mailbox?: EstateEvidencePorts['mailbox'];
  /** Unix seconds; the approver's clock. */
  now?(): number;
  /** The issuer's vc+jwt facet as it is live on chain now, resolved by the approver itself; null when it is not. */
  facet(order: EstateBadgeOrder): Promise<VcJwtIssuerFacet | null>;
};
export function membershipApproverReads(host: Pick<ReturnType<typeof estateMembershipHost>, 'kept' | 'approvedBadge'>, reads: ApproverReads):
  Pick<EstateApproverPorts, 'readConnection' | 'readApprovedBadge'> {
  return {
    async readConnection(order) {
      const kept = await host.kept(order.operation as `0x${string}`);
      const row = estateCredentialTypeById(order.credentialType);
      // The order names a row; the kept issuance must be that row's, for that member.
      if (!kept || !row || kept.type !== row.key || kept.connection.member !== order.member) return null;
      const { connection, evidence } = kept;
      const held = await row.evidence({ estate: connection.estate, chainId: connection.chainId, member: connection.member,
        operation: connection.operation, observedAt: connection.observedAt, evidence }, {
        now: reads.now ?? (() => Math.floor(Date.now() / 1000)),
        custodies: (member, custody: MembershipCustody) => credentialCustodies(reads.custody, member as Address, custody as ActorCredential),
        ...(reads.mailbox ? { mailbox: reads.mailbox } : {}),
      }) === true;
      // Under each rule acceptance IS the evidence, so one check answers both. `false` is denied by checkEstateBadge.
      return evidence.kind === 'custody-session' ? { ...connection, accepted: held, custody: held }
        : { ...connection, accepted: held, mailbox: held, receipt: evidence.receipt };
    },
    async readApprovedBadge(order) {
      const live = await reads.facet(order);
      return live ? host.approvedBadge(order.operation as `0x${string}`, live) : null;
    },
  };
}
export function estateMembershipApprover(host: Pick<ReturnType<typeof estateMembershipHost>, 'kept' | 'approvedBadge'>,
  ports: Omit<EstateApproverPorts, 'readConnection' | 'readApprovedBadge'> & ApproverReads) {
  const { custody, facet, mailbox, ...rest } = ports;
  return createEstateBadgeApprover({ ...rest, ...membershipApproverReads(host, { custody, facet, ...(mailbox ? { mailbox } : {}), now: rest.now }) });
}

/**
 * The loopback listener the installation's private VPC service routes to (beside the publication host, on its own
 * port in the same isolated namespace). It carries the three membership calls to `endpoint`, which authenticates the
 * runtime's caller token. Nothing about a request is logged.
 */
export function membershipListener(endpoint: (request: Request) => Promise<Response>) {
  const refused = JSON.stringify({ error: 'membership_issue_refused' });
  return createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'private, no-store');
    try {
      const bearer = req.headers['x-ap-authorization'];
      if (req.method !== 'POST' || typeof bearer !== 'string' || req.headers['content-type'] !== 'application/json' ||
          !/^\/v1\/estate-membership\/(?:open|record|advance)$/.test(req.url ?? '')) throw Error();
      let size = 0;
      const parts: Buffer[] = [];
      for await (const chunk of req) {
        if ((size += chunk.length) > 20_000) throw Error();
        parts.push(chunk);
      }
      const out = await endpoint(new Request('http://127.0.0.1' + req.url, { method: 'POST',
        headers: { authorization: bearer, 'content-type': 'application/json' }, body: Buffer.concat(parts) }));
      res.writeHead(out.status).end(await out.text());
    } catch { res.writeHead(403).end(refused); }
  });
}
