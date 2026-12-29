// A PERMISSION NAMES THE CONTRACTS THAT ENFORCE IT, so moving a chain's contracts ends every one signed before the move:
// the account keeps its address, but "this organization lets me act for it" no longer verifies. This writes the same
// permission again under the current contracts: same two parties, same limits, same end. The holder of the account that
// gave it signs it once more. Nothing is widened: an address that did not move is left as it was, so a limit whose
// enforcer is unknown here still limits.
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { parseAbi, type Address, type Hex } from 'viem';
import type { DelegationWire } from './delegation';

/** Old contract address (lower case) → the address that has that job now. */
export type MovedAddresses = ReadonlyMap<string, string>;

export function movedAddresses(before: Record<string, unknown> | undefined, now: Record<string, unknown>): MovedAddresses {
  const isAddress = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v);
  return new Map(Object.entries(before ?? {}).filter(([k, v]) => isAddress(v) && isAddress(now[k]) && v.toLowerCase() !== (now[k] as string).toLowerCase()).map(([k, v]) => [(v as string).toLowerCase(), now[k] as string]));
}

/** The unsigned permission under the current contracts, or null when this one does not depend on a contract that moved. */
export function underCurrentContracts(wire: DelegationWire, moved: MovedAddresses): DelegationWire | null {
  if (!wire.caveats.some((c) => moved.has(c.enforcer.toLowerCase()))) return null;
  return {
    ...wire, signature: '0x',
    caveats: wire.caveats.map((c) => ({
      ...c,
      enforcer: (moved.get(c.enforcer.toLowerCase()) ?? c.enforcer) as typeof c.enforcer,
      // Limits that list contracts (which ones may be called) list the ones that replaced them. ABI words, 32 bytes each.
      terms: (`0x${(c.terms.slice(2).match(/.{1,64}/g) ?? []).map((w) => (w.length === 64 && w.startsWith('0'.repeat(24)) && moved.has(`0x${w.slice(24).toLowerCase()}`) ? '0'.repeat(24) + moved.get(`0x${w.slice(24).toLowerCase()}`)!.slice(2).toLowerCase() : w)).join('')}`) as typeof c.terms,
    })),
  };
}

const ABI = parseAbi(['function isRevoked(bytes32) view returns (bool)', 'function isValidSignature(bytes32,bytes) view returns (bytes4)']);
export interface PermissionReader { readContract(args: { address: Address; abi: typeof ABI; functionName: 'isRevoked' | 'isValidSignature'; args: readonly unknown[] }): Promise<unknown> }
const hashAt = (w: DelegationWire, chainId: number, manager: Address): Hex => hashDelegation({ ...w, salt: BigInt(w.salt) } as unknown as Delegation, chainId, manager);

/** Is this permission still meant? One that was withdrawn, or has ended, is never given again. A chain that cannot be
 *  read THROWS: nothing is signed on a guess. */
export async function stillGiven(wire: DelegationWire, at: { reader: PermissionReader; chainId: number; previousManager: Address; previousTimestamp?: string; now?: number }): Promise<boolean> {
  const window = wire.caveats.find((c) => c.enforcer.toLowerCase() === at.previousTimestamp?.toLowerCase());
  const until = window ? BigInt(`0x${window.terms.slice(-64)}`) : 0n;
  if (until && until <= BigInt(at.now ?? Math.floor(Date.now() / 1000))) return false;
  return (await at.reader.readContract({ address: at.previousManager, abi: ABI, functionName: 'isRevoked', args: [hashAt(wire, at.chainId, at.previousManager)] })) === false;
}

/** Does the account that gave it accept the signature, asked on the chain before anything is saved? */
export const accepted = async (wire: DelegationWire, at: { reader: PermissionReader; chainId: number; manager: Address }): Promise<boolean> =>
  (await at.reader.readContract({ address: wire.delegator as Address, abi: ABI, functionName: 'isValidSignature', args: [hashAt(wire, at.chainId, at.manager), wire.signature] })) === '0x1626ba7e';

export interface LinkRow { agent: Address; relationship?: string; stewardshipDelegation?: unknown; membershipDelegation?: unknown }
/** Which of a person's agents still wait for a signature after a contract move. For someone who signs with a device, who is
 *  asked nothing on a page load: the Home lists these and they start it (`ContractMoveOffer`). Only a permission this person
 *  can sign for, that depends on a replaced contract, and that was neither withdrawn nor ended. Reads only. */
export async function awaitingRenewal<T extends LinkRow>(rows: readonly T[], person: string,
  ask: { moved: MovedAddresses; stillGiven: (wire: DelegationWire) => Promise<boolean>; custodies: (account: string) => Promise<boolean> }): Promise<T[]> {
  const waits = await Promise.all(rows.map(async (row) => {
    if ((row.relationship ?? 'steward') === 'member') return false;
    for (const old of [row.stewardshipDelegation, row.membershipDelegation] as Array<DelegationWire | undefined>) {
      const giver = String(old?.delegator ?? '').toLowerCase();
      if (!old?.caveats || (giver !== row.agent.toLowerCase() && giver !== person.toLowerCase()) || !underCurrentContracts(old, ask.moved)) continue;
      if (await ask.stillGiven(old) && await ask.custodies(old.delegator)) return true;
    }
    return false;
  }));
  return rows.filter((_, i) => waits[i]);
}
