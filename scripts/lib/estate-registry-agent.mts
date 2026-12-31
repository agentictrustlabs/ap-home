// THE ESTATE'S REGISTRY AGENT — the Smart Agent its AIMS conformance statement is ABOUT and signed by (spec 450 §10,
// aims-w2 D5: `estate` = `eip155:<chainId>:<registry>`), declared in the estate's declaration as `agents.registry`.
//
// A one-click estate had none (found running the AIMS gates on fr-estate-5: "declares no agents.registry — a statement
// has no subject and no signer"). The build makes it with the estate's OWN keys, beside its other agents: salt 4 over
// the interactions key (0 interactions, 1 harness, 2 the estate agent, 3 its treasury), typed `registry` with the
// service role `registry` (agent-naming ROLE_TYPED), registered under the estate's name. Idempotent: an agent already
// deployed and typed is left as it is. It never prints a key: it logs addresses and transaction hashes.
import { AgentAccountClient, buildExecuteCallData } from '@agenticprimitives/agent-account';
import { AGENT_TYPE_ID, PREDICATE_ID, agentProfileResolverTypeAbi, buildDeclareAgentTypeCalls } from '@agenticprimitives/agent-naming';
import { createPublicClient, decodeEventLog, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { withPaymasterService, type PaymasterServiceSetting } from '../../apps/shared/src/paymaster-service.ts';
import { CHAIN_POLL_MS } from './chain-poll.mts';

export const REGISTRY_AGENT_SALT = 4n;

const NONCE_ABI = [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ name: 'sender', type: 'address' }, { name: 'key', type: 'uint192' }], outputs: [{ type: 'uint256' }] }] as const;
const OP_EVENT = { type: 'event', name: 'UserOperationEvent', inputs: [
  { name: 'userOpHash', type: 'bytes32', indexed: true }, { name: 'sender', type: 'address', indexed: true },
  { name: 'paymaster', type: 'address', indexed: true }, { name: 'nonce', type: 'uint256' },
  { name: 'success', type: 'bool' }, { name: 'actualGasCost', type: 'uint256' }, { name: 'actualGasUsed', type: 'uint256' }] } as const;

export interface RegistryAgentInput {
  estate: string;
  rpcUrl: string;
  chainId: number;
  deployment: Record<string, unknown>;
  /** The estate's interactions key (the custodian of all its own agents). Never printed. */
  interactionsKey: Hex;
  /** The estate's relay key, which pays gas. Never printed. */
  relayKey: Hex;
  /** The town's paymaster service (`paymasterServiceOf(env)`): "chain-gateway" — the gateway at rpcUrl signs each op's
   *  paymaster data (ERC-7677); null — none. Said by every caller, never assumed. */
  paymasterService: PaymasterServiceSetting | null;
  log?: (line: string) => void;
}

export async function ensureRegistryAgent(input: RegistryAgentInput): Promise<{ registry: Address; changed: boolean }> {
  const log = input.log ?? ((l: string) => console.log(l));
  const DEP = input.deployment;
  const ENTRY_POINT = DEP.entryPoint as Address;
  const PROFILE_RESOLVER = DEP.agentProfileResolver as Address;
  const PAYMASTER = DEP.smartAgentPaymaster as Address;
  const chain = { id: input.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(input.rpcUrl) });
  const client = withPaymasterService(new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: ENTRY_POINT, factory: DEP.agentAccountFactory as Address }), { setting: input.paymasterService, rpcUrl: input.rpcUrl });
  const custodian = privateKeyToAccount(input.interactionsKey);
  const spec = { custodians: [custodian.address] as readonly Address[], salt: REGISTRY_AGENT_SALT };
  const registry = ((await client.getAddressForAgentAccount(spec)) as Address).toLowerCase() as Address;
  const nonceOf = (sender: Address) => pc.readContract({ address: ENTRY_POINT, abi: NONCE_ABI, functionName: 'getNonce', args: [sender, 0n] });

  // One call as one userOp from the registry agent, signed by its custodian; waits for the nonce to move (the gateway
  // caches reads — fr-estate-4's AA25) and reads the EntryPoint's verdict.
  async function send(call: { to: Address; value: bigint; data: Hex }, what: string): Promise<void> {
    let receipt: Awaited<ReturnType<typeof client.submitCallUserOp>>['receipt'] | undefined;
    for (let attempt = 0; ; attempt++) {
      const built = await client.buildCallUserOp({ sender: registry, callData: buildExecuteCallData({ to: call.to, value: call.value, data: call.data }), paymaster: PAYMASTER });
      const used = BigInt(built.userOp.nonce);
      if ((await nonceOf(registry).catch(() => used)) !== used && attempt < 5) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      built.userOp.signature = await custodian.signMessage({ message: { raw: built.userOpHash } });
      try { ({ receipt } = await client.submitCallUserOp(built.userOp, privateKeyToAccount(input.relayKey))); }
      catch (e) { if (attempt < 2 && /AA25|invalid account nonce|did not succeed/i.test((e as Error).message)) { await new Promise((r) => setTimeout(r, 3000)); continue; } throw e; }
      for (let i = 0; i < 20 && (await nonceOf(registry).catch(() => used + 1n)) <= used; i++) await new Promise((r) => setTimeout(r, 750));
      break;
    }
    if (!receipt) throw new Error(`${what}: not sent`);
    let ok: boolean | null = null;
    for (const l of receipt.logs) { try { ok = decodeEventLog({ abi: [OP_EVENT], data: l.data, topics: l.topics }).args.success as boolean; } catch { /* another event */ } }
    if (receipt.status !== 'success' || ok === false) throw new Error(`${what}: reverted (tx ${receipt.transactionHash})`);
    log(`  ${what}: done (tx ${receipt.transactionHash})`);
  }

  let changed = false;
  if (!(await client.isDeployed(registry).catch(() => false))) {
    await client.createAgentAccountFromPrivateKey(spec, input.relayKey);
    for (let i = 0; i < 10 && !(await client.isDeployed(registry).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 1500));
    if (!(await client.isDeployed(registry).catch(() => false))) throw new Error('the registry agent\'s deploy did not take');
    log(`  deploy the registry agent ${registry}: done`);
    changed = true;
  }
  const registered = (await pc.readContract({ address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'isRegistered', args: [registry] }).catch(() => false)) === true;
  const typeId = registered ? await pc.readContract({ address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'getBytes32Property', args: [registry, PREDICATE_ID.agentType] }).catch(() => null) : null;
  if (typeId !== AGENT_TYPE_ID.registry) {
    // The typed setters are onlyRegistered, so each call goes alone, in order.
    const calls = buildDeclareAgentTypeCalls({ profileResolver: PROFILE_RESOLVER, agent: registry, agentType: 'registry', serviceRole: 'registry', registered, displayName: `${input.estate} registry` });
    for (const [i, c] of calls.entries()) await send({ to: c.to as Address, value: c.value ?? 0n, data: c.data as Hex }, `declare the registry agent (${i + 1}/${calls.length})`);
    changed = true;
  }
  return { registry, changed };
}
