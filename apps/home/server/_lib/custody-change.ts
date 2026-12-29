// Spec 470. The bearer names a chain-qualified agent. Never strip a foreign
// chain off a session subject and apply the change to a local address.
import { custodyMutationRefusal } from '@ap-home/shared/custody-change';
import { CHAIN_ID, CONTRACTS } from '../../src/lib/chain';

export async function custodyChangeGuard(env: { RPC_URL?: string }, agentId: string): Promise<Response | null> {
  const prefix = 'eip155:' + CHAIN_ID + ':';
  if (typeof agentId !== 'string' || !agentId.startsWith(prefix))
    return Response.json({ error: 'custody_account_mismatch' }, { status: 403 });
  const refusal = await custodyMutationRefusal({
    account: agentId.slice(prefix.length), chainId: CHAIN_ID, entryPoint: CONTRACTS.entryPoint,
    rpcUrl: env.RPC_URL || process.env.NEXT_PUBLIC_RPC_URL,
  });
  return refusal ? Response.json({ error: refusal.error }, { status: refusal.status }) : null;
}
