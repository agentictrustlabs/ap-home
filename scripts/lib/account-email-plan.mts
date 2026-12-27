// S2 FOR ACCOUNT-ONLY EMAIL VERIFIED: what it is, how it is kept between steps, and what the chain says of it. Pure but
// for `readGround`, which only reads. scripts/account-email.mts is the command line; docs/runbooks/account-only-email.md
// is the procedure.
import { keccak256, parseAbi, type Address, type Hex } from 'viem';
import { approvedHashKey, approvedHashRegistryAbi } from '@agenticprimitives/agent-account';
import { ACCOUNT_STANDING_MAX_SECONDS, accountEmailProfile, accountIssuerKeyId } from '../../apps/agent-runtime/src/account-email/profile.ts';
import { parseAccountEmailSettings, residentDigest, type AccountEmailSettings } from '../../apps/agent-runtime/src/account-email/settings.ts';
import { buildIssuanceStanding, parseIssuanceStanding } from '../../apps/agent-runtime/src/evidence/issuance-standing.ts';
import type { EstateIssuanceRecord } from '../estate-oneclick/estate-issuance-steps.mts';

const need: (ok: unknown, what: string) => asserts ok = (ok, what) => { if (!ok) throw new Error(what); };

/** The estate's public facts, each from the record or generated file named. */
export interface AccountEmailFacts {
  record: EstateIssuanceRecord;
  homeOrigin: string;
  chainId: number;
  actor: Address;
  audience: string;
  approvedHashRegistry: Address;
}
/** Kept in the operator's private folder between the steps: S2 has a random salt, so its digest exists only once. */
export interface AccountEmailPlan { type: 'ap.account-email-plan.v1'; estate: string; standing: unknown; standingHash: Hex; issuer: Address; validAfter: number; validUntil: number; approve: { to: Address; value: '0'; data: Hex }; revoke: { to: Address; value: '0'; data: Hex } }

export function planOf(f: AccountEmailFacts): AccountEmailPlan {
  need(f.record.standing && f.record.approver, 'the estate has no standing approval S and no approver key: run its issuance steps first');
  const s = parseIssuanceStanding(f.record.standing.wire), { definitionDigest, policyDigest } = accountEmailProfile(f.homeOrigin);
  need(s.chainId === f.chainId, 'S is for another chain');
  const issuer = String((s.wire as { delegator: string }).delegator).toLowerCase() as Address;
  const built = buildIssuanceStanding({
    issuer, approver: f.record.approver.address as Address, homeOrigin: f.homeOrigin, types: [{ credentialTypeDigest: definitionDigest, policyDigest }], ruleIds: ['mailbox-challenge-v1'],
    issuerKeyId: accountIssuerKeyId(f.record.estate), audience: f.audience, chainId: f.chainId, delegationManager: s.delegationManager, enforcers: s.enforcers, validForSeconds: ACCOUNT_STANDING_MAX_SECONDS - 120,   // the wire starts a minute before now: seven days in all, never more
  });
  const call = (c: { to: Address; data: Hex }) => ({ to: c.to.toLowerCase() as Address, value: '0' as const, data: c.data });
  return { type: 'ap.account-email-plan.v1', estate: f.record.estate, standing: JSON.parse(JSON.stringify(built.standing)) as unknown, standingHash: built.standingHash, issuer, validAfter: built.validAfter, validUntil: built.validUntil, approve: call(built.approve), revoke: call(built.revoke) };
}

const CUSTODY = parseAbi(['function isCustodian(address) view returns (bool)', 'function custodianCount() view returns (uint256)', 'function custodyEpoch() view returns (uint64)', 'function isRevoked(bytes32) view returns (bool)']);
interface Reader {
  getChainId(): Promise<number>; getBlock(i?: { blockNumber: bigint }): Promise<{ number: bigint; hash: Hex; timestamp: bigint }>;
  getCode(i: { address: Address; blockNumber: bigint }): Promise<Hex | undefined>; getStorageAt(i: { address: Address; slot: Hex; blockNumber: bigint }): Promise<Hex | undefined>;
  readContract(i: never): Promise<unknown>;
}
const SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' as const;
/** One block, read only. */
export async function readGround(c: Reader, q: { issuer: Address; custodian: Address; registry: Address; approvedHashRegistry: Address; delegationManager: Address; hashes: readonly Hex[] }) {
  const [chainId, genesis, block] = await Promise.all([c.getChainId(), c.getBlock({ blockNumber: 0n }), c.getBlock()]), at = { blockNumber: block.number };
  const read = (address: Address, functionName: string, args: readonly unknown[] = [], abi: unknown = CUSTODY) => c.readContract({ address, abi, functionName, args, ...at } as never);
  const [epoch, isCustodian, custodians, registryCode, accountCode, slot] = await Promise.all([read(q.issuer, 'custodyEpoch'), read(q.issuer, 'isCustodian', [q.custodian]), read(q.issuer, 'custodianCount'),
    c.getCode({ address: q.registry, ...at }), c.getCode({ address: q.issuer, ...at }), c.getStorageAt({ address: q.issuer, slot: SLOT, ...at })]);
  need(registryCode && registryCode !== '0x', 'there is no contract at the credential standing registry');
  need(accountCode && accountCode !== '0x' && slot, 'there is no account at the issuer');
  const standing = await Promise.all(q.hashes.map(async (hash) => ({ hash, approved: await read(q.approvedHashRegistry, 'isApproved', [q.issuer, approvedHashKey(hash, epoch as bigint)], approvedHashRegistryAbi) === true, revoked: await read(q.delegationManager, 'isRevoked', [hash]) === true })));
  return { chainId, block: block.number, at: Number(block.timestamp), custodyEpoch: Number(epoch), isCustodian: isCustodian === true, custodians: Number(custodians), standing,
    chain: { chainId, genesisHash: genesis.hash, registry: { address: q.registry.toLowerCase() as Address, codeHash: keccak256(registryCode) },
      approvedAccounts: { codeHashes: [keccak256(accountCode)], implementations: [('0x' + slot.slice(-40)) as Address] } } };
}
export type Ground = Awaited<ReturnType<typeof readGround>>;

/** `ACCOUNT_EMAIL` for the five Workers. Checked by the parser each of them uses. `residents` are addresses; only digests leave. */
export function settingsText(f: AccountEmailFacts, plan: AccountEmailPlan, ground: Ground, i: { custodian: Address; residents: readonly string[]; until: number; signerSha256: string; statusSha256: string }): { text: string; settings: AccountEmailSettings } {
  need(i.residents.length >= 1 && i.residents.every((r) => /^0x[0-9a-fA-F]{40}$/.test(r)), 'the residents file holds one agent address per line');
  need(i.until <= plan.validUntil, 'the list may not outlive S2');
  const text = JSON.stringify({ type: 'ap.account-email.v1', estate: plan.estate, homeOrigin: f.homeOrigin, custodian: i.custodian.toLowerCase(), custodyEpoch: ground.custodyEpoch, actor: f.actor.toLowerCase(), audience: f.audience,
    chain: ground.chain, approvedHashRegistry: f.approvedHashRegistry.toLowerCase(), standing: plan.standing, residents: { until: i.until, digests: [...new Set(i.residents.map((r) => residentDigest(plan.estate, r)))] },
    callers: { signerSha256: i.signerSha256, statusSha256: i.statusSha256 } });
  return { text, settings: parseAccountEmailSettings(text) };
}
