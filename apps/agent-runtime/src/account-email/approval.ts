// THE THREE LAYERS BETWEEN A REQUEST AND THE ISSUER'S KEY, each pure over its own ports and settings.
//
//   approveAccountEmail     approver Worker    the list, the exact pair, the code, the town's accreditation; key A signs ONE child of S2
//   authorizeAccountEmail   authority Worker   the same again, and both wires on chain now; judged before AND after the signature
//   releaseAccountEmail     signer Worker      the same again offline, its own ledger, its own read that S2 stands; asks the runtime's key
//
// The account key is held at the key service for the runtime, so the signature itself is made in key.ts, which checks once more.
import { recoverAddress, type Address, type Hex } from 'viem';
import { approvedHashKey, approvedHashRegistryAbi } from '@agenticprimitives/agent-account';
import { custodyEpochAbi, isRevokedAbi } from '@agenticprimitives/chain-state-viem';
import { createIssuanceRelease, intentDigest, type Delegation, type MandateUseLedger, type MethodAuthorizationChecks } from '@agenticprimitives/delegation';
import type { EstateEvidencePorts } from '../estate-credential-types.js';
import { wire } from '../evidence/authority.js';
import { deriveIssuanceChild } from '../evidence/issuance-standing.js';
import { checkAccountEmailOrder, checkAccountEmailRelease, checkMailbox } from './order.js';
import type { AccountEmailSettings } from './settings.js';

const refuse = (word: string): never => { throw Error(word); };

/** One verified head and reads pinned to it (shared/verified-chain `pinnedChainPort`). */
export interface StandingChain {
  getChainId(): Promise<number>;
  getBlock(i: { blockTag: 'finalized' } | { blockNumber: bigint }): Promise<{ number: bigint; hash: string }>;
  readContract(i: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; blockNumber: bigint }): Promise<unknown>;
}
/** Does S2 stand on chain NOW: approved by the issuer under its present custody epoch, that epoch the pinned one, and not revoked? */
export async function standingStands(s: AccountEmailSettings, chain: StandingChain): Promise<boolean> {
  const [chainId, head] = await Promise.all([chain.getChainId(), chain.getBlock({ blockTag: 'finalized' })]);
  if (chainId !== s.chainId) return false;
  const read = (address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) => chain.readContract({ address, abi, functionName, args, blockNumber: head.number });
  const [epoch, approved, revoked] = await Promise.all([
    read(s.issuer, custodyEpochAbi, 'custodyEpoch'),
    read(s.approvedHashRegistry, approvedHashRegistryAbi, 'isApproved', [s.issuer, approvedHashKey(s.standingHash, BigInt(s.custodyEpoch))]),
    read(s.delegationManager, isRevokedAbi, 'isRevoked', [s.standingHash]),
  ]);
  return epoch === BigInt(s.custodyEpoch) && approved === true && revoked === false && (await chain.getBlock({ blockNumber: head.number })).hash === head.hash;
}

export interface ApproverPorts {
  now(): number;
  mailbox: EstateEvidencePorts['mailbox'];
  /** The town's accreditation of this issuer for this type definition, exactly as the web-issued credential needs it. */
  accredited(): Promise<boolean>;
  kept(key: string): Promise<unknown>;
  keep(key: string, value: unknown, until: number): Promise<unknown>;
  /** Approver key A over the child's EIP-712 digest. */
  sign(digest: Hex): Promise<Hex>;
}
export async function approveAccountEmail(s: AccountEmailSettings, order: unknown, p: ApproverPorts): Promise<{ wire: unknown; standing: unknown }> {
  const now = p.now(), c = checkAccountEmailOrder(s, order, now);
  await checkMailbox(s, c, p.mailbox, now);
  if (await p.accredited() !== true) refuse('account_email_not_accredited');
  const key = intentDigest({ type: 'AccountEmailChildV1', standing: s.standingHash, operation: c.order.operation, step: c.step });
  const held = await p.kept(key) as { wire: unknown; standing: unknown } | null;
  if (held) return held;
  const child = await deriveIssuanceChild(s.standing, { actor: s.actor, step: c.step, now }, async (digest) => {
    const signature = await p.sign(digest);
    if ((await recoverAddress({ hash: digest, signature })).toLowerCase() !== s.approver) refuse('approver_key_mismatch');
    return signature;
  });
  if (!child.ok) return refuse('account_email_not_covered');
  return await p.keep(key, { wire: child.wire, standing: child.standing }, child.validUntil - 30) as { wire: unknown; standing: unknown };
}

export interface AuthorityPorts {
  now(): number;
  mailbox: EstateEvidencePorts['mailbox'];
  grant(order: unknown): Promise<{ wire: unknown; standing: unknown }>;
  /** One judgement's chain: the delegation checks at one verified head, S2 standing there, and the exit comparison. */
  judgement(): { checks(): Promise<MethodAuthorizationChecks>; stands(): Promise<boolean>; settled(): Promise<boolean> };
  uses: MandateUseLedger;
  consume(...keys: string[]): Promise<boolean>;
  sign(cmd: { order: unknown; mandate: unknown; standing: unknown }): Promise<Hex>;
  /** One attempt's name, for the mandate's single use. */
  attempt(): string;
}
export async function authorizeAccountEmail(s: AccountEmailSettings, order: unknown, p: AuthorityPorts): Promise<{ signature: Hex }> {
  const holder = p.attempt();
  let approved: string | undefined, granted: { wire: unknown; standing: unknown } | undefined;
  const judge = async () => {
    const now = p.now(), c = checkAccountEmailOrder(s, order, now), chain = p.judgement();
    const answer = granted = await p.grant(order);
    await checkMailbox(s, c, p.mailbox, now);
    const mandate = wire.parse(answer.wire) as Delegation, standing = wire.parse(answer.standing) as Delegation;
    if (await chain.stands() !== true) refuse('account_email_standing_not_approved');
    const decision = await createIssuanceRelease({
      mandate, standing, issuer: s.issuer, actor: s.actor, pins: { standingHash: s.standingHash, approver: s.approver }, enforcers: s.enforcers, checks: await chain.checks(), now: p.now, holder,
      // The mandate is spent only after the head it was judged at is confirmed.
      uses: { ...p.uses, claim: async (use) => { if (await chain.settled() !== true) refuse('account_email_head_moved'); return p.uses.claim(use); } },
    }).judge(c.step);
    if (decision.decision !== 'allow' || decision.obligations.length || (approved && approved !== decision.evidence.mandateRef)) return refuse('account_email_not_authorized');
    approved = decision.evidence.mandateRef;
    return c;
  };
  const c = await judge();
  if (await p.consume('account-email:' + c.order.operation, 'account-email-child:' + approved!) !== true) refuse('account_email_already_used');
  const signature = await p.sign({ order, mandate: granted!.wire, standing: granted!.standing });
  // What changed while the key was signing is caught here: a signature nobody receives and nobody anchors verifies nowhere.
  await judge();
  if ((await recoverAddress({ hash: c.signingDigest, signature })).toLowerCase() !== s.custodian) return refuse('account_email_signature_refused');
  return { signature };
}

export interface SignerPorts {
  now(): number;
  mailbox: EstateEvidencePorts['mailbox'];
  consume(...keys: string[]): boolean;
  stands(): Promise<boolean>;
  /** The runtime's key entrypoint (key.ts `sign`), under this Worker's own caller token. */
  key(cmd: unknown): Promise<Hex>;
}
export async function releaseAccountEmail(s: AccountEmailSettings, cmd: unknown, p: SignerPorts): Promise<{ signature: Hex }> {
  const now = p.now(), r = await checkAccountEmailRelease(s, cmd, now);
  await checkMailbox(s, r, p.mailbox, now);
  if (await p.stands() !== true) refuse('account_email_standing_not_approved');
  if (!p.consume('account-email-child:' + r.mandateRef, 'account-email:' + r.order.operation)) refuse('account_email_already_used');
  const signature = await p.key(cmd);
  if ((await recoverAddress({ hash: r.signingDigest, signature })).toLowerCase() !== s.custodian) refuse('account_email_signature_refused');
  return { signature };
}
