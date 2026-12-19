// SEC-H2 — server-side stewardship verification. `controlsOrg` (invite / remove) used to trust the
// `relationship` field of the `related:<person>:<org>` KV link, which the person can WRITE via
// /connect/related-orgs — so anyone could fabricate a steward link and invite/remove members of an
// org they don't steward. This verifies the org→person stewardship delegation ON-CHAIN instead: the
// person cannot forge the ORG's ERC-1271 signature, so the wire's SOURCE (the untrusted KV link) no
// longer matters. Mirrors the DO's isSteward: delegator/delegate bind + the POSITIVE oversight-delegation
// shape (one definition, in `@agenticprimitives/context`) + ERC-1271 + unrevoked.
import { createPublicClient, http, isAddress, parseAbi, type Hex } from 'viem';
import { chainStewardshipCheck, oversightCheckInputs, oversightShapeCheck } from '@ap-home/shared/oversight-check';
import type { Address } from '@agenticprimitives/types';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL, OVERSIGHT_CONTRACTS } from '../../src/lib/chain';
import { verifyDelegation, type IncomingDelegation } from './verify-delegation';

const IS_REVOKED_ABI = [
  { type: 'function', name: 'isRevoked', stateMutability: 'view', inputs: [{ name: 'delegationHash', type: 'bytes32' }], outputs: [{ name: 'revoked', type: 'bool' }] },
] as const;

/** Shape only — signature and revocation are checked below, by this file's own chain reads. */
const isOversightShape = oversightShapeCheck(OVERSIGHT_CONTRACTS, { chainId: CHAIN_ID, delegationManager: CONTRACTS.delegationManager });

/** True iff `wire` is a genuine, live org→person STEWARDSHIP delegation. Fail-closed everywhere. */
export async function verifyStewardship(
  env: { RPC_URL?: string },
  org: string,
  person: string,
  wire: IncomingDelegation | null | undefined,
): Promise<boolean> {
  try {
    // Cheap positive shape filter before any chain read. Hold on to the Home's
    // bounded retries, approval evidence and custody-epoch checks as well.
    if (!isAddress(org, { strict: false }) || !isAddress(person, { strict: false })) return false;
    if (!wire || !(await isOversightShape({ org, person, wire }))) return false;
    if (!(await verifyDelegation(env, wire)).ok) return false;
    // Spec 445, A1110-N-1. The authoritative package check includes the
    // organization's account class, the exact signed wire and revocation.
    const client = createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL) });
    const check = chainStewardshipCheck({
      ...oversightCheckInputs(OVERSIGHT_CONTRACTS),
      chainId: CHAIN_ID,
      delegationManager: CONTRACTS.delegationManager,
      validator: CONTRACTS.universalSignatureValidator,
      validatorAbi: parseAbi(['function isValidSig(address signer, bytes32 digest, bytes signature) returns (bool)']),
      isRevokedAbi: IS_REVOKED_ABI,
      getCode: args => client.getCode(args),
      readContract: async args => {
        const value = await client.readContract(args);
        if (typeof value !== 'boolean') throw new Error('Missing stewardship check result');
        return value;
      },
    });
    return await check({ org, person, wire });
  } catch {
    return false;
  }
}

/** ERC-1271 (the delegator signed) + timestamp window + unrevoked on chain. Fail-closed. */
async function liveAndSignedByOrg(env: { RPC_URL?: string }, wire: IncomingDelegation): Promise<boolean> {
  // ERC-1271 (org signed) + timestamp window.
  const v = await verifyDelegation(env, wire);
  if (!v.ok) return false;
  // Unrevoked on-chain.
  try {
    const client = createPublicClient({ transport: http((env.RPC_URL || DEFAULT_RPC_URL)) });
    const revoked = (await client.readContract({
      address: CONTRACTS.delegationManager as Address,
      abi: IS_REVOKED_ABI,
      functionName: 'isRevoked',
      args: [v.digest as Hex],
    })) as boolean;
    return revoked === false;
  } catch {
    return false; // fail-closed on chain-read failure
  }
}

/**
 * True iff `wire` is a live org→member grant the ORGANIZATION signed (its member-access grant, handed to an invitee by
 * an invitation): delegator = org, delegate = member, ERC-1271 by the org, inside its time window, unrevoked. This is the
 * organization's side of a membership; the member's own member→org delegation is only theirs. Fail-closed.
 */
export async function verifyOrgGrantToMember(
  env: { RPC_URL?: string },
  org: string,
  member: string,
  wire: IncomingDelegation | null | undefined,
): Promise<boolean> {
  if (!wire?.signature || !Array.isArray(wire.caveats)) return false;
  if (wire.delegator?.toLowerCase() !== org.toLowerCase()) return false;
  if (wire.delegate?.toLowerCase() !== member.toLowerCase()) return false;
  return liveAndSignedByOrg(env, wire);
}
