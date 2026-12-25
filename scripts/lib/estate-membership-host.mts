// Managed operator host only, beside the estate's publication host. It joins the issuer vault's status acts with the
// estate's pinned membership profile and serves the estate runtime's one caller. The operator supplies every
// authority port: the vault under its external key, the live authorization readers, the finality reader, the
// observer, the roster decision and the issuer's transaction ceremony. Nothing here holds a signing key.
//
// Two separate things run here (Ring 0 spec 465 §6.2.0, silent issuance):
//   `endpoint`      the runtime's three membership calls. An issuance writes in the issuer vault only. It sends no
//                   transaction, moves no head and asks no observer.
//                   One endpoint for every row of the estate's credential type table (Ring 0 spec 465 D1): the
//                   member row always, the email row when the operator binds a mailbox receipt verifier.
//   `publication`   the issuer's clock. The host calls `publication.tick()` at fixed times, whether or not anything
//                   was issued or revoked (`publicationClock`). It alone uses `submit` and `observe`.
import { createServer } from 'node:http';
import type { VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import type { Address, Hex } from 'viem';
import { createStatusFinalityReader, statusProfileAbi, type ProfileReader, type StatusProfile } from '../../apps/vault/src/issuer-publication-journal.ts';
import { createStatusSubmitter, type StatusSubmitterOptions } from '../../apps/vault/src/estate-membership-ports.ts';
import type { IssuanceEvidence, IssuanceType, MemberCustody, MembershipConnection } from '../../apps/vault/src/estate-membership-issuance.ts';
import { credentialCustodies, type ActorCredential, type MayActForDeps } from '../../apps/agent-runtime/src/stands-for.ts';
import { createEstateBadgeApprover, type EstateApproverPorts } from '../../apps/agent-runtime/src/evidence/estate-approver.ts';
import type { EstateBadgeOrder } from '../../apps/agent-runtime/src/evidence/client.ts';
import type { SendAsAgent } from './agent-userop.mts';
import { createIssuerStatusActs, type IssuerActOptions } from '../../apps/vault/src/credential-status-acts.ts';
import { createPublicationJournal } from '../../apps/vault/src/issuer-publication-journal.ts';
import { createMembershipIssuance, membershipIssuanceEndpoint, type MembershipIssuanceOptions } from '../../apps/vault/src/estate-membership-issuance.ts';
import { createScheduledPublication, type ScheduledPublicationOptions } from '../../apps/vault/src/issuer-scheduled-publication.ts';
import { approvedMembershipBadge, estateCredential, type MembershipIssuerSettings } from '../../apps/agent-runtime/src/estate-membership-issuer.ts';
import {
  ESTATE_CREDENTIAL_TYPES, estateCredentialTypeById, type EstateCredentialTypeRow, type EstateEvidencePorts, type MembershipCustody,
  type VerifyMailboxReceipt,
} from '../../apps/agent-runtime/src/estate-credential-types.ts';

export interface MembershipHostAuthority extends IssuerActOptions, Pick<ScheduledPublicationOptions, 'submit' | 'observe' | 'periodMs'> {
  /** The estate's member rule, read by the operator now (`memberCustodyRule`). The runtime's word alone is not acceptance. */
  acceptMember(connection: MembershipConnection, custody: MemberCustody): Promise<boolean>;
  /** The vc+jwt facet's public key, pinned from the approved installation. */
  publicKeyJwk: MembershipIssuanceOptions['pins']['publicKeyJwk'];
  /** The mailbox challenge as this host pins it: the receipt's audience and the verifier bound to the challenge
   *  service's public key. Absent, this host does not issue Email Verified: the type is refused at `open`. The
   *  single-use ledger is the issuer vault's own (`service.receipts`). */
  mailbox?: { audience: string; verifyMailboxReceipt: VerifyMailboxReceipt };
}

export function estateMembershipHost(settings: MembershipIssuerSettings, authority: MembershipHostAuthority, callerSha256: string) {
  const { acceptMember, submit, observe, periodMs, publicKeyJwk, mailbox, ...status } = authority;
  const issuer = settings.issuer.toLowerCase();
  if (status.profile.issuer.toLowerCase() !== issuer || status.profile.chainId !== settings.chainId || status.facets[0] !== settings.keyId)
    throw Error('membership_host_pins');
  const journal = createPublicationJournal(status);
  const acts = createIssuerStatusActs(status);
  // One harness entry per row of the estate's table, built from the row: its pinned policy, its credential, and its
  // evidence check over THIS host's readers (the operator's chain read, the operator's receipt verifier and ledger).
  const evidencePorts = (connection: MembershipConnection): EstateEvidencePorts => ({
    now: () => Math.floor(status.now() / 1000),
    custodies: (_member, custody) => acceptMember(connection, custody),
    ...(mailbox ? { mailbox: { origin: settings.homeOrigin, audience: mailbox.audience, verifyMailboxReceipt: mailbox.verifyMailboxReceipt, receipts: service.receipts } } : {}),
  });
  const entry = (row: EstateCredentialTypeRow): IssuanceType => ({
    policyDigest: row.profile(settings.homeOrigin).pins.policyDigest,
    badge: (connection, slots) => estateCredential(row, settings, connection, slots),
    interval: row.interval,
    accept: async (connection, evidence) => await row.evidence({ estate: connection.estate, chainId: connection.chainId, member: connection.member,
      operation: connection.operation, observedAt: connection.observedAt, evidence }, evidencePorts(connection)) === true,
  });
  const service = createMembershipIssuance({
    acts, vault: status.vault, now: status.now,
    pins: { estate: settings.estate, chainId: settings.chainId, issuer, publicKeyJwk },
    types: { member: entry(ESTATE_CREDENTIAL_TYPES.member), ...(mailbox ? { email: entry(ESTATE_CREDENTIAL_TYPES.email) } : {}) },
  });
  const publication = createScheduledPublication({
    acts, finalizedHead: () => journal.readFinalizedHead('eip155:' + settings.chainId + ':' + issuer),
    vault: status.vault, issuer, chainId: settings.chainId, now: status.now, periodMs, submit, observe,
  });
  return {
    service,
    /** The issuer's clock: `tick()` at fixed times; `change(command, { urgent })` for a suspension or revocation. */
    publication,
    /** Mount on the private service the runtime's `ESTATE_MEMBERSHIP_ISSUER` binding reaches. */
    endpoint: membershipIssuanceEndpoint(service, callerSha256),
    /** For the independent approver's `readApprovedBadge`, with the facet the approver resolved itself. */
    async approvedBadge(operation: `0x${string}`, facet: VcJwtIssuerFacet) {
      const kept = await service.approval(operation);
      return kept ? approvedMembershipBadge(settings, kept, facet) : null;
    },
    /** For the approver's `readConnection`: the fixed observation. Acceptance and custody are the approver's own reads. */
    async connection(operation: `0x${string}`) { return (await service.approval(operation))?.connection ?? null; },
    /** The fixed observation with the evidence it was opened on (the credential it was proved by, or the mailbox
     *  receipt) and its row, for the approver's own check of that evidence. */
    async kept(operation: `0x${string}`): Promise<{ type: keyof typeof ESTATE_CREDENTIAL_TYPES; connection: MembershipConnection; custody?: MemberCustody; evidence: IssuanceEvidence } | null> {
      const k = await service.approval(operation);
      return k ? { type: k.type, connection: k.connection, ...(k.custody ? { custody: k.custody } : {}), evidence: k.evidence } : null;
    },
  };
}

// ── the operator's ports, as built ──────────────────────────────────────────────────────────────────────────────

type CustodyReader = Pick<MayActForDeps, 'isCustodian' | 'hasPasskey'>;
const CUSTODY_ABI = [
  { type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'hasPasskey', stateMutability: 'view', inputs: [{ name: 'credentialIdDigest', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
] as const;
const NONCE_ABI = [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ name: 'sender', type: 'address' }, { name: 'key', type: 'uint192' }], outputs: [{ type: 'uint256' }] }] as const;

/** The two account reads the member rule runs on, through the operator's own chain reader (`readContract` only). */
export function custodyReader(client: { readContract(input: { address: Address; abi: typeof CUSTODY_ABI; functionName: 'isCustodian' | 'hasPasskey'; args: readonly [Hex] }): Promise<unknown> }): CustodyReader {
  return {
    isCustodian: async (account, eoa) => (await client.readContract({ address: account, abi: CUSTODY_ABI, functionName: 'isCustodian', args: [eoa] })) === true,
    hasPasskey: async (account, digest) => (await client.readContract({ address: account, abi: CUSTODY_ABI, functionName: 'hasPasskey', args: [digest] })) === true,
  };
}

/**
 * `acceptMember`: THE ESTATE'S MEMBER RULE. A member is a person whose sign-in credential custodies their agent on
 * this estate's chain now. It is the one custody test the Home's payment gate and the runtime's membership route ask
 * (`credentialCustodies`, stands-for.ts), read here by the operator instead of taken from the runtime. No roster.
 * An unreadable chain, another chain or another estate is "no".
 */
export function memberCustodyRule(pins: { estate: string; chainId: number }, reader: CustodyReader) {
  return async (connection: MembershipConnection, custody: MemberCustody): Promise<boolean> =>
    connection.estate === pins.estate && connection.chainId === pins.chainId &&
    await credentialCustodies(reader, connection.member as Address, custody as ActorCredential);
}

/**
 * The host's timer for `publication.tick()`. It fires on the wall clock at every multiple of `everyMs` (so the times
 * are fixed and do not drift with how long a tick took), never in response to a request, and one tick at a time.
 * `everyMs` must be shorter than the five minutes a retained observation lives, or nothing can be delivered between
 * ticks. Publications themselves happen once per `periodMs` of the host authority. Returns the stop function.
 */
export function publicationClock(publication: { tick(): Promise<unknown> }, everyMs: number, now: () => number = Date.now) {
  if (!Number.isSafeInteger(everyMs) || everyMs < 1000 || everyMs >= 300_000) throw Error('publication_clock_invalid');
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
 * `submit`: the issuer's transaction ceremony, composed from the journal's own call (`statusCommitmentCall`), the
 * approved finality reader (`createStatusFinalityReader`) and the issuer agent's sender (`userOpSender`). `reader` is
 * the installation's approved RPC with `latest` and `finalized`; `nonce` reads the issuer account's EntryPoint nonce.
 */
export function statusSubmission(input: Pick<StatusSubmitterOptions, 'vault' | 'now' | 'resendAfterMs' | 'maxAttempts'> & {
  profile: StatusProfile; reader: ProfileReader; nonce(): Promise<bigint>; send: SendAsAgent;
}) {
  const { profile, reader } = input;
  return createStatusSubmitter({
    profile, vault: input.vault, now: input.now,
    ...(input.resendAfterMs === undefined ? {} : { resendAfterMs: input.resendAfterMs }),
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    readFinal: createStatusFinalityReader(profile, reader, input.now),
    chain: {
      nonce: input.nonce,
      async latest() {
        if (await reader.getChainId() !== profile.chainId) throw Error('wrong_status_chain');
        const tip = await reader.getBlock({ blockTag: 'latest' });
        return reader.readContract({ address: profile.resolver, abi: statusProfileAbi, functionName: 'getBytes32Property',
          args: [profile.issuer, profile.predicate], blockNumber: tip.number });
      },
    },
    // One call, one operation, the recorded nonce. The log line carries no address and no digest.
    send: (call, nonce) => input.send(profile.issuer, call, 'publish the status commitment', { nonce }),
  });
}

/** The issuer account's nonce, straight from the EntryPoint (agent-userop.mts reads it the same way). */
export const entryPointNonce = (client: { readContract(input: { address: Address; abi: typeof NONCE_ABI; functionName: 'getNonce'; args: readonly [Address, bigint] }): Promise<bigint> },
  entryPoint: Address, issuer: Address) => () => client.readContract({ address: entryPoint, abi: NONCE_ABI, functionName: 'getNonce', args: [issuer, 0n] });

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
