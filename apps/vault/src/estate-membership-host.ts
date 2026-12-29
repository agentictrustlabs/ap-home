// THE ESTATE ISSUER'S HARNESS, composed (Ring 0 spec 465 §6.2; docs/runbooks/connect-credential-acts.md). It joins
// the issuer vault's status acts with the estate's pinned credential type rows and serves the estate runtime's one
// caller. The installation supplies every authority port: the vault under its external key, the live authorization
// readers, the finality reader, the observer, the member rule's chain reader and the issuer's transaction ceremony.
// Nothing here holds a signing key. Pure over its ports: it runs unchanged in the vault Worker
// (estate-issuer-worker.ts) and under the build scripts' tests (scripts/lib/estate-membership-host.mts re-exports it).
//
// Two separate things run here (Ring 0 spec 465 §6.2.0, silent issuance):
//   `endpoint`      the runtime's three membership calls. An issuance writes in the issuer vault only. It sends no
//                   transaction, moves no head and asks no observer.
//                   One endpoint for every row of the estate's credential type table (Ring 0 spec 465 D1): the
//                   member row always, the email row when the operator binds a mailbox receipt verifier.
//   `publication`   the issuer's clock. `publication.tick()` runs at fixed times, whether or not anything was issued
//                   or revoked (issuer-publication-clock.ts). It alone uses `submit` and `observe`.
//
// The rows live in apps/agent-runtime (their builders need the credential packages the runtime signs with). The
// modules imported from there are pure: the row table and the one credential builder.
import type { Address, Hex } from 'viem';
import { createStatusFinalityReader, statusProfileAbi, type ProfileReader, type StatusProfile } from './issuer-publication-journal.js';
import { createStatusSubmitter, type StatusSubmitterOptions } from './estate-membership-ports.js';
import { createIssuerStatusActs, type IssuerActOptions } from './credential-status-acts.js';
import { createPublicationJournal } from './issuer-publication-journal.js';
import { createMembershipIssuance, membershipIssuanceEndpoint, type IssuanceEvidence, type IssuanceType, type MemberCustody,
  type MembershipConnection, type MembershipIssuanceOptions } from './estate-membership-issuance.js';
import { createScheduledPublication, type ScheduledPublicationOptions } from './issuer-scheduled-publication.js';
import { approvedMembershipBadge, estateCredential, type KeptEstateBadge, type MembershipIssuerSettings } from '../../agent-runtime/src/estate-membership-issuer.js';
import {
  ESTATE_CREDENTIAL_TYPES, estateCredentialKeysAt, estateCredentialType, type EstateCredentialTypeRow, type EstateEvidencePorts, type VerifyMailboxReceipt,
  type EstateIssuanceKey,
} from '../../agent-runtime/src/estate-credential-types.js';

/** The issuer agent's sender (scripts/lib/agent-userop.mts `SendAsAgent`, or a bound service with the same call). */
export type SendAsAgent = (sender: Address, call: { to: Address; value?: bigint; data: Hex }, what: string, pin?: { nonce: bigint }) => Promise<void>;
export type { MembershipIssuerSettings };

export interface MembershipHostAuthority extends IssuerActOptions, Pick<ScheduledPublicationOptions, 'submit' | 'observe' | 'periodMs'> {
  /** The estate's member rule, read by the operator now (`memberCustodyRule`). The runtime's word alone is not acceptance. */
  acceptMember(connection: MembershipConnection, custody: MemberCustody): Promise<boolean>;
  /** The pause while an `open` waits for another request's signature (estate-membership-issuance.ts `wait`). */
  wait?(ms: number): Promise<void>;
  /** The start of an issuance request (estate-membership-issuance.ts `begin`). */
  begin?(key?: EstateIssuanceKey): void;
  /** Is the member's agent on the estate's chain at a verified final head? Asked only after the member rule said no,
   *  to tell "the agent's deployment is not final yet" from a refusal (spec 466 L6). Absent: every no is a refusal. */
  memberSettled?(member: string, observedAt: number): Promise<boolean>;
  /** The vc+jwt facet's public key, pinned from the approved installation. */
  publicKeyJwk: MembershipIssuanceOptions['pins']['publicKeyJwk'];
  /** The mailbox challenge as this host pins it: the receipt's audience and the verifier bound to the challenge
   *  service's public key. Absent, this host does not issue Email Verified: the type is refused at `open`. The
   *  single-use ledger is the issuer vault's own (`service.receipts`). */
  mailbox?: { audience: string; verifyMailboxReceipt: VerifyMailboxReceipt };
  /** Present only on the AP1 deployment that opts into the reserved policy. */
  reserved?: EstateEvidencePorts['reserved'];
  /** The operator's own reading of the estate's name registry, on a Home whose estate attests names. */
  ownsName?: EstateEvidencePorts['ownsName'];
}

export function estateMembershipHost(settings: MembershipIssuerSettings, authority: MembershipHostAuthority, callerSha256: string) {
  const { acceptMember, memberSettled, submit, observe, periodMs, publicKeyJwk, mailbox, reserved, ownsName, begin, wait, ...status } = authority;
  const issuer = settings.issuer.toLowerCase();
  if (status.profile.issuer.toLowerCase() !== issuer || status.profile.chainId !== settings.chainId || status.facets[0] !== settings.keyId)
    throw Error('membership_host_pins');
  const journal = createPublicationJournal(status);
  const acts = createIssuerStatusActs(status);
  // One harness entry per row of the estate's table, built from the row: its pinned policy, its credential, and its
  // evidence check over THIS host's readers (the operator's chain read, the operator's receipt verifier and ledger).
  // UNREADABLE IS NOT "NO" (spec 466 L47). A chain read that failed says nothing about the person. It is never taken as
  // acceptance, and it is answered "not yet", so the runtime asks again inside its bound, instead of a refusal that made
  // the person's page start the whole issuance over. This host lives for one request; so does this set.
  const unread = new Set<string>();
  const evidencePorts = (connection: MembershipConnection): EstateEvidencePorts => ({
    now: () => Math.floor(status.now() / 1000),
    custodies: async (_member, custody) => {
      try { return await acceptMember(connection, custody); }
      catch (e) { unread.add(connection.operation); throw e; }
    },
    ...(reserved ? { reserved } : {}),
    ...(ownsName ? { ownsName: async (order, name) => {
      try { return await ownsName(order, name); }
      catch (e) { unread.add(connection.operation); throw e; }
    } } : {}),
    ...(mailbox ? { mailbox: { origin: settings.homeOrigin, audience: mailbox.audience, verifyMailboxReceipt: mailbox.verifyMailboxReceipt, receipts: service.receipts } } : {}),
  });
  const entry = (row: EstateCredentialTypeRow): IssuanceType => ({
    policyDigest: row.profile(settings.homeOrigin).pins.policyDigest,
    badge: (connection, slots, evidence) => estateCredential(row, settings, connection, slots, evidence.kind === 'name-ownership' ? evidence.receipt : undefined),
    interval: row.interval,
    accept: async (connection, evidence) => await row.evidence({ estate: connection.estate, chainId: connection.chainId, member: connection.member,
      operation: connection.operation, observedAt: connection.observedAt, evidence }, evidencePorts(connection)) === true,
    // Custody and a name are read from the chain: a fact made seconds ago may only be waiting to become final.
    ...((row.key === 'member' || row.key === 'name') && memberSettled ? { notYet: async (connection: MembershipConnection) =>
      unread.has(connection.operation) || await memberSettled(connection.member, connection.observedAt).catch(() => false) === false } : {}),
  });
  const service = createMembershipIssuance({
    acts, vault: status.vault, now: status.now, ...(begin ? { begin } : {}), ...(wait ? { wait } : {}),
    pins: { estate: settings.estate, chainId: settings.chainId, issuer, publicKeyJwk },
    types: { member: entry(ESTATE_CREDENTIAL_TYPES.member), ...(mailbox ? { email: entry(ESTATE_CREDENTIAL_TYPES.email) } : {}),
      ...(ownsName && estateCredentialKeysAt(settings.homeOrigin).includes('name') ? { name: entry(ESTATE_CREDENTIAL_TYPES.name) } : {}),
      ...(reserved ? { reserved: entry(estateCredentialType('reserved')) } : {}) },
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
    /** For the approver's `readConnection`: the fixed observation. Acceptance and custody are the approver's own reads. */
    async connection(operation: `0x${string}`) { return (await service.approval(operation))?.connection ?? null; },
    /** The fixed observation with the evidence it was opened on (the credential it was proved by, or the mailbox
     *  receipt) and its row, for the approver's own check of that evidence. */
    async kept(operation: `0x${string}`): Promise<{ type: EstateIssuanceKey; connection: MembershipConnection; custody?: MemberCustody; evidence: IssuanceEvidence; badge: KeptEstateBadge } | null> {
      const k = await service.approval(operation);
      return k ? { type: k.type, connection: k.connection, ...(k.custody ? { custody: k.custody } : {}), evidence: k.evidence, badge: approvedMembershipBadge(settings, k) } : null;
    },
  };
}

// ── the operator's ports, as built ──────────────────────────────────────────────────────────────────────────────

export interface CustodyReader {
  isCustodian(account: Address, eoa: Address): Promise<boolean>;
  hasPasskey(account: Address, digest: Hex): Promise<boolean>;
}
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

/** The word a member's evidence fails with when the chain could not be read (spec 466 L47). Never a "yes", and never a
 *  "no" about the person either: the issuer answers "not yet" and is asked again, inside the runtime's bound. */
export const CUSTODY_UNREAD = 'custody_unread';
/** Does `custody` custody `account` on chain now? An unreadable chain is `custody_unread`, never an answer. The same test, word for word, as the
 *  runtime's `credentialCustodies` (apps/agent-runtime/src/stands-for.ts), which the Home's payment gate and the
 *  membership route ask; restated because that module also carries the runtime's standing reads. */
async function custodies(reader: CustodyReader, account: Address, custody: MemberCustody): Promise<boolean> {
  try {
    return custody.kind === 'eoa'
      ? (await reader.isCustodian(account, custody.address as Address)) === true
      : (await reader.hasPasskey(account, custody.digest as Hex)) === true;
  } catch {
    throw Error(CUSTODY_UNREAD);
  }
}

/**
 * `acceptMember`: THE ESTATE'S MEMBER RULE. A member is a person whose sign-in credential custodies their agent on
 * this estate's chain now. It is the one custody test the Home's payment gate and the runtime's membership route ask
 * (`credentialCustodies`, stands-for.ts), read here by the operator instead of taken from the runtime. No roster.
 * Another chain or another estate is "no". An unreadable chain throws `custody_unread`: nothing was learned.
 */
export function memberCustodyRule(pins: { estate: string; chainId: number }, reader: CustodyReader) {
  return async (connection: MembershipConnection, custody: MemberCustody): Promise<boolean> =>
    connection.estate === pins.estate && connection.chainId === pins.chainId && await custodies(reader, connection.member as Address, custody);
}

/**
 * `memberSettled`: has the final chain this operator can verify reached the proposal? The member rule's "no" is
 * final only when it was read at a head that could hold what the runtime observed. Two things make it "not yet":
 *   - the member's agent has no code at the verified final head (it was deployed in a block not final here yet);
 *   - the verified final head is OLDER than the runtime's observation (`observedAt`). A person's custody is often
 *     changed after her agent is deployed (the sign-in that follows the deployment adds its credential), and the
 *     operator's finality reader follows the chain a block or two behind the runtime's own reading. Found on AP1
 *     when the request began at sign-in (spec 466 L7): the agent's code was final, the credential was not yet.
 * The runtime's `observedAt` decides nothing here but whether to ask again: the rule is read again, at a final head,
 * by this operator, every time. On an idle chain a true "no" is said again until a block newer than the observation
 * is final (at most one empty-block period), inside the runtime's bound.
 * One finality reading and one code read through the operator's own reader. An unreadable chain throws, which the
 * caller treats as a refusal.
 */
export function memberSettledAt(reader: {
  getBlock(input: { blockTag: 'finalized' } | { blockNumber: bigint }): Promise<{ number: bigint; hash: string; timestamp?: bigint }>;
  getCode(input: { address: Address; blockNumber: bigint }): Promise<string | undefined>;
}) {
  return async (member: string, observedAt: number): Promise<boolean> => {
    if (!/^0x(?!0{40}$)[0-9a-f]{40}$/.test(member) || !Number.isSafeInteger(observedAt)) throw Error('membership_connection_invalid');
    const head = await reader.getBlock({ blockTag: 'finalized' });
    if (typeof head.timestamp !== 'bigint') throw Error('head_without_time');
    const code = await reader.getCode({ address: member as Address, blockNumber: head.number });
    // Entry and exit, as every read at the head: the reader must still hold that block at that height.
    if ((await reader.getBlock({ blockNumber: head.number })).hash !== head.hash) throw Error('head_not_canonical');
    return typeof code === 'string' && /^0x[0-9a-fA-F]{2,}$/.test(code) && head.timestamp >= BigInt(observedAt);
  };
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
