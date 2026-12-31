// THE ESTATE'S AGENTS, HANDED TO ITS KEY VAULT — and its local keys retired (ap-home key inventory, 2026-12-21).
//
// bootstrap-estate charters the estate's own agents over a LOCAL interactions key, and the build pays their gas with a
// LOCAL relay key: both live in the estate's custody file. The `custody` step moved only the harness agent onto the
// key vault's interactions key; the interactions service agent, the estate agent, its treasury and its registry agent
// stayed custodied by the local key — a raw key in a file controlling the estate's APrim. This hands every one of them
// to the vault key (rotate-custodian.mts: add the vault key, remove the local one, in one userOp each), sends the local
// relay's leftover gas back to the funder, and says which custody-file lines are now dead. Pure reads and decisions
// here; the caller runs the rotations and edits the file. It never prints a key.
import { AgentAccountClient } from '@agenticprimitives/agent-account';
import { createPublicClient, http, type Address } from 'viem';
import { CHAIN_POLL_MS } from './chain-poll.mts';

/** The estate's own agents, by salt over the interactions key (bootstrap-estate 0/1, add-estate-agent 2,
 *  estate-treasury 3, estate-registry-agent 4). */
export const ESTATE_AGENT_SALTS = [
  { salt: 0n, role: 'interactions service agent' },
  { salt: 1n, role: 'harness agent' },
  { salt: 2n, role: 'estate agent' },
  { salt: 3n, role: 'treasury' },
  { salt: 4n, role: 'registry agent' },
] as const;

const CUSTODY_ABI = [{ type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] }] as const;

export interface AgentCustody { role: string; agent: Address; deployed: boolean; vault: boolean; local: boolean }
export type CustodyAction = { agent: Address; role: string; add: boolean; remove: boolean };

/** What to do for one agent: nothing when the vault key holds it alone; else add the vault key and/or drop the local. */
export function custodyAction(c: AgentCustody): CustodyAction | null {
  if (!c.deployed) return null;
  if (c.vault && !c.local) return null;
  if (!c.vault && !c.local) throw new Error(`${c.role} ${c.agent} is held by neither the local key nor the vault key — stop: someone else custodies it`);
  return { agent: c.agent, role: c.role, add: !c.vault, remove: c.local };
}

/** Where each of the estate's agents stands. `localKey` is the local interactions key's ADDRESS (never the key). */
export async function readEstateCustody(o: { rpcUrl: string; chainId: number; entryPoint: Address; factory: Address; localKey: Address; vaultKey: Address }): Promise<AgentCustody[]> {
  const client = new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, rpcUrl: o.rpcUrl, chainId: o.chainId, entryPoint: o.entryPoint, factory: o.factory });
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(o.rpcUrl) });
  return Promise.all(ESTATE_AGENT_SALTS.map(async ({ salt, role }) => {
    const agent = ((await client.getAddressForAgentAccount({ custodians: [o.localKey], salt })) as Address).toLowerCase() as Address;
    const deployed = await client.isDeployed(agent).catch(() => false);
    if (!deployed) return { role, agent, deployed, vault: false, local: false };
    const [vault, local] = await Promise.all([o.vaultKey, o.localKey].map((k) => pc.readContract({ address: agent, abi: CUSTODY_ABI, functionName: 'isCustodian', args: [k] }) as Promise<boolean>));
    return { role, agent, deployed, vault, local };
  }));
}

/** The custody file without the two retired keys; a comment says where custody went. */
export function retireLocalKeys(file: string, vaultKey: Address, at: string): string {
  const kept = file.split('\n').filter((l) => !/^(A2A_MASTER_PRIVATE_KEY|A2A_INTERACTIONS_SESSION_PRIVATE_KEY)=/.test(l));
  return `${kept.join('\n').replace(/\n*$/, '\n')}# ${at}: the local relay and interactions keys were retired — every estate agent is custodied by the key vault's interactions key ${vaultKey}\n`;
}
