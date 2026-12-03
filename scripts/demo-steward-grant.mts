// THE DEMO STEWARD'S GRANT FROM ONE DEMO PERSON (aims-w2 review F2) — built in one place, for the provisioning script and
// its test. The shape and what it still allows are stated on `DEMO_STEWARD_GRANT_DAYS` in estate-shape.mts.
import { buildCaveat, encodeAllowedTargetsTerms, encodeTimestampTerms, encodeValueTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import type { Address } from 'viem';
import { demoStewardGrantTargets } from './estate-shape.mts';

export type ChainRecord = Record<string, unknown> & { chainId: number | string; delegationManager: string; timestampEnforcer: string; valueEnforcer: string; allowedTargetsEnforcer: string };

/** her → steward, oversight-shaped and nothing more: [timestamp now..now+days, value 0, allowedTargets = the governance
 *  contracts the recogniser requires]. Unsigned; her key signs `digest`. */
export function buildDemoStewardGrant(input: { her: Address; steward: Address; record: ChainRecord; nowS: number; days: number; salt: bigint }): { grant: Delegation; digest: `0x${string}`; validUntil: number; targets: Address[] } {
  const targets = demoStewardGrantTargets(input.record) as Address[];
  if (!targets.length) throw new Error('the chain record names no governance contracts — a stewardship grant cannot be shaped');
  const validUntil = input.nowS + input.days * 86_400;
  const grant: Delegation = {
    delegator: input.her, delegate: input.steward, authority: ROOT_AUTHORITY,
    caveats: [
      buildCaveat(input.record.timestampEnforcer as Address, encodeTimestampTerms(input.nowS - 60, validUntil)),
      buildCaveat(input.record.valueEnforcer as Address, encodeValueTerms(0n)),
      buildCaveat(input.record.allowedTargetsEnforcer as Address, encodeAllowedTargetsTerms(targets)),
    ],
    salt: input.salt, signature: '0x',
  };
  return { grant, digest: hashDelegation(grant, Number(input.record.chainId), input.record.delegationManager as Address), validUntil, targets };
}
