// ONE CALL AS ONE USEROP FROM A SMART AGENT — signed by the account that custodies it, gas paid by the relayer.
//
// Moved here from estate-treasury-chain.mts unchanged, so the treasury and the issuer step (scripts/lib/issuer-chain.mts)
// send the same way: one call per userOp (never a batch: a handleOps tx succeeds when the inner call reverted, so the
// EntryPoint's verdict is read back from the UserOperationEvent), and the account's nonce read straight from the
// EntryPoint, because the chain gateway may cache a read for a beat (fr-estate-4: AA25 on a stale nonce).
// The custodian and relayer are viem accounts: after the build's vault-custody step they are the estate's key-vault
// keys (scripts/lib/vault-accounts.mts), and no raw key is held here.
import { AgentAccountClient, buildExecuteCallData } from '@agenticprimitives/agent-account';
import { createPublicClient, decodeEventLog, http, type Address, type Hex, type LocalAccount } from 'viem';
import { CHAIN_POLL_MS } from './chain-poll.mts';

const NONCE_ABI = [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ name: 'sender', type: 'address' }, { name: 'key', type: 'uint192' }], outputs: [{ type: 'uint256' }] }] as const;
const OP_EVENT = { type: 'event', name: 'UserOperationEvent', inputs: [
  { name: 'userOpHash', type: 'bytes32', indexed: true }, { name: 'sender', type: 'address', indexed: true },
  { name: 'paymaster', type: 'address', indexed: true }, { name: 'nonce', type: 'uint256' },
  { name: 'success', type: 'bool' }, { name: 'actualGasCost', type: 'uint256' }, { name: 'actualGasUsed', type: 'uint256' }] } as const;

export interface UserOpSenderInput {
  client: AgentAccountClient;
  rpcUrl: string;
  chainId: number;
  entryPoint: Address;
  paymaster: Address;
  custodian: LocalAccount;
  relayer: LocalAccount;
  log: (line: string) => void;
}

/** `pin.nonce`: sign only an operation that carries exactly this account nonce. A caller that recorded the nonce before
 *  sending can then send again safely: the EntryPoint executes at most one operation per nonce. */
export type SendAsAgent = (sender: Address, call: { to: Address; value?: bigint; data: Hex }, what: string, pin?: { nonce: bigint }) => Promise<void>;

export function userOpSender(input: UserOpSenderInput): SendAsAgent {
  const chain = { id: input.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(input.rpcUrl) });
  const { client, custodian, relayer, log } = input;
  const nonceOf = (sender: Address) => pc.readContract({ address: input.entryPoint, abi: NONCE_ABI, functionName: 'getNonce', args: [sender, 0n] });
  return async (sender, call, what, pin) => {
    // Each send waits until the account's nonce has moved past the one it used, and a stale build is rebuilt once.
    let receipt: Awaited<ReturnType<typeof client.submitCallUserOp>>['receipt'] | undefined;
    for (let attempt = 0; ; attempt++) {
      const built = await client.buildCallUserOp({ sender, callData: buildExecuteCallData({ to: call.to, value: call.value ?? 0n, data: call.data }), paymaster: input.paymaster });
      const used = BigInt(built.userOp.nonce);
      const now = await nonceOf(sender).catch(() => used);
      if (now !== used && attempt < 5) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      if (pin && used !== pin.nonce) throw new Error(`${what}: the account has moved past the recorded nonce`);
      built.userOp.signature = await custodian.signMessage({ message: { raw: built.userOpHash } });
      try {
        ({ receipt } = await client.submitCallUserOp(built.userOp, relayer));
      } catch (e) {
        if (attempt < 2 && /AA25|invalid account nonce|did not succeed/i.test((e as Error).message)) { await new Promise((r) => setTimeout(r, 3000)); continue; }
        throw e;
      }
      for (let i = 0; i < 20 && (await nonceOf(sender).catch(() => used + 1n)) <= used; i++) await new Promise((r) => setTimeout(r, 750));
      break;
    }
    let ok: boolean | null = null;
    if (!receipt) throw new Error(`${what}: not sent`);
    for (const l of receipt.logs) { try { ok = decodeEventLog({ abi: [OP_EVENT], data: l.data, topics: l.topics }).args.success as boolean; } catch { /* another event */ } }
    if (receipt.status !== 'success' || ok === false) throw new Error(`${what}: reverted (tx ${receipt.transactionHash})`);
    log(`  ${what}: done (tx ${receipt.transactionHash})`);
  };
}
