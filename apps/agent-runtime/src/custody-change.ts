// Spec 470. Account mutations require an already deployed sender or target.
import { custodyMutationRefusal } from '@ap-home/shared/custody-change';

export function existingAccountRefusal(env: { CHAIN_ID?: string; ENTRY_POINT?: string; RPC_URL?: string },
  account: string, custodian?: string) {
  return custodyMutationRefusal({
    chainId: Number(env.CHAIN_ID), entryPoint: env.ENTRY_POINT, rpcUrl: env.RPC_URL, account, custodian,
  });
}
