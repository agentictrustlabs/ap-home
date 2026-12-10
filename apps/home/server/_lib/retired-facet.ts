// Does a sign-in facet name a home this estate can no longer operate? (see src/lib/home-standing.ts)
import { createPublicClient, http } from 'viem';
import { CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { addressOfAgent, homeStanding } from '../../src/lib/home-standing';

/** `true` when the facet's home is bound to an earlier generation's EntryPoint, `false` when it is current or not yet
 *  deployed, `'unreadable'` when the chain did not answer. The caller refuses on `'unreadable'`: it never guesses. */
export async function retiredFacet(env: { RPC_URL?: string }, facet: string): Promise<boolean | 'unreadable'> {
  const account = addressOfAgent(facet);
  if (!account) return false;
  try {
    const client = createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL) });
    return (await homeStanding(client, account, CONTRACTS.entryPoint)) === 'retired';
  } catch (e) {
    console.error('[retired-facet] chain read failed', { facet, error: String(e) });
    return 'unreadable';
  }
}
