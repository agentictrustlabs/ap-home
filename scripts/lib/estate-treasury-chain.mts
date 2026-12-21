// The estate agent's own treasury, and estate payments from it — the CHAIN half of scripts/estate-treasury.mts, as one
// function: the CLI calls it, and so does the one-click build's `federation` step (scripts/estate-oneclick/run.mts).
// What it decides comes from ./estate-treasury.mts (pure); this reads the chain and signs with the estate's own keys.
// It never prints a key: what it logs is addresses, amounts and transaction hashes.
import { AgentAccountClient, buildExecuteCallData } from '@agenticprimitives/agent-account';
import { AGENT_TYPE_ID, PREDICATE_ID, agentProfileResolverTypeAbi, buildDeclareAgentTypeCalls } from '@agenticprimitives/agent-naming';
import { RELATIONSHIP_TYPE, agentRelationshipAbi, buildActivateEdgeCall, buildConfirmEdgeCall, buildProposeEdgeCall, computeEdgeId, type RelationshipType } from '@agenticprimitives/agent-relationships';
import { createPublicClient, decodeEventLog, getAddress, http, type Address, type Hex, type LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { withPaymasterService, type PaymasterServiceSetting } from '../../apps/shared/src/paymaster-service.ts';
import { APRIM_SYMBOL, aprim, buildAllowanceCall, buildConfigureCall, erc20Abi, estateCreditsAbi, type EstateServicesConfig } from '../../apps/home/src/lib/estate-services';
const NONCE_ABI = [{ type: 'function', name: 'getNonce', stateMutability: 'view', inputs: [{ name: 'sender', type: 'address' }, { name: 'key', type: 'uint192' }], outputs: [{ type: 'uint256' }] }] as const;
import { EDGE_STATUS, ESTATE_AGENT_SALT, EXIT, TREASURY_SALT, configFindings, estateIdFor, plan, type State, type Step, type Wanted } from './estate-treasury.mts';

export interface TreasuryInput extends Wanted {
  estate: string;
  rpcUrl: string;
  chainId: number;
  /** The chain's deployment record (entryPoint, agentAccountFactory, agentProfileResolver, smartAgentPaymaster, agentRelationship). */
  deployment: Record<string, unknown>;
  /** The estate's interactions key: custodian of the estate agent (salt 2) and of its treasury (salt 3). Before the
   *  build's vault-custody step only; afterwards the custodian is the vault key (`custodian`). One or the other. */
  interactionsKey?: Hex;
  /** Pays gas for the userOps. Needed only with `run`. Or `relayer`. */
  relayKey?: Hex;
  /** The custodian as an account that signs userOp hashes: the estate's vault interactions key (createKmsViemAccount),
   *  after vault-custody retired the local key (ap-home #284). Needs `addresses`. */
  custodian?: LocalAccount;
  /** The gas payer as an account that signs transactions: the estate's vault relay key. */
  relayer?: LocalAccount;
  /** The estate agent and its treasury, from the estate's record. Required with `custodian`: both addresses were
   *  derived from the ORIGINAL custodian (salts 2 and 3), which the vault key replaced, so they cannot be derived
   *  from it. The treasury can only be used as it already is: deploying one needs the original custodian. */
  addresses?: { agent: Address; treasury: Address };
  /** The Home's estate-services document (coin addresses). Needed only with a gate. */
  services: EstateServicesConfig | null;
  /** false: read and say what would be done. true: do what is missing, then read again and require nothing left. */
  run: boolean;
  /** The town's paymaster service (`paymasterServiceOf(env)`): "chain-gateway" — the gateway at rpcUrl signs each op's
   *  paymaster data (ERC-7677); null — none. Said by every caller, never assumed. */
  paymasterService: PaymasterServiceSetting | null;
  /** Address overrides an estate's file may carry (PROFILE_RESOLVER, PAYMASTER, AGENT_RELATIONSHIP). */
  overrides?: { profileResolver?: string; paymaster?: string; relationships?: string };
  log?: (line: string) => void;
}

export interface TreasuryOutcome {
  /** EXIT.ok · EXIT.failed · EXIT.usage · EXIT.notReady */
  code: number;
  agent: Address;
  treasury: Address;
  estateId: Hex;
  /** What was (or, without `run`, would be) done. */
  steps: Step[];
  /** The daily cap the estate is (or would be) configured with. */
  dailyCap: bigint;
  /** The state read last (after the run, with `run`). */
  state: State | null;
  error?: string;
}

const OP_EVENT = { type: 'event', name: 'UserOperationEvent', inputs: [
  { name: 'userOpHash', type: 'bytes32', indexed: true }, { name: 'sender', type: 'address', indexed: true },
  { name: 'paymaster', type: 'address', indexed: true }, { name: 'nonce', type: 'uint256' },
  { name: 'success', type: 'bool' }, { name: 'actualGasCost', type: 'uint256' }, { name: 'actualGasUsed', type: 'uint256' }] } as const;

export async function estateTreasury(input: TreasuryInput): Promise<TreasuryOutcome> {
  const log = input.log ?? ((l: string) => console.log(l));
  const { estate, services, deployment: DEP } = input;
  const ENTRY_POINT = DEP.entryPoint as Address;
  const FACTORY = DEP.agentAccountFactory as Address;
  const PROFILE_RESOLVER = (input.overrides?.profileResolver ?? DEP.agentProfileResolver) as Address;
  const PAYMASTER = (input.overrides?.paymaster ?? DEP.smartAgentPaymaster) as Address;
  const RELATIONSHIPS = (input.overrides?.relationships ?? DEP.agentRelationship) as Address;
  const CHARTERED_UNDER = RELATIONSHIP_TYPE.CHARTERED_UNDER as RelationshipType;

  const chain = { id: input.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ chain, transport: http(input.rpcUrl) });
  const client = withPaymasterService(new AgentAccountClient({ rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: ENTRY_POINT, factory: FACTORY }), { setting: input.paymasterService, rpcUrl: input.rpcUrl, chainId: input.chainId, entryPoint: ENTRY_POINT });

  if (!input.custodian === !input.interactionsKey) throw new Error('estateTreasury: give the interactions key OR the vault custodian, exactly one');
  if (input.custodian && !input.addresses) throw new Error('estateTreasury: a vault custodian needs the estate\'s agent and treasury addresses');
  const custodian: LocalAccount = input.custodian ?? privateKeyToAccount(input.interactionsKey!);
  const relayer: LocalAccount | null = input.relayer ?? (input.relayKey ? privateKeyToAccount(input.relayKey) : null);
  const agentSpec = { custodians: [custodian.address] as readonly Address[], salt: ESTATE_AGENT_SALT };
  const treasurySpec = { custodians: [custodian.address] as readonly Address[], salt: TREASURY_SALT };
  const agent = (input.addresses?.agent ?? (await client.getAddressForAgentAccount(agentSpec))).toLowerCase() as Address;
  const treasury = (input.addresses?.treasury ?? (await client.getAddressForAgentAccount(treasurySpec))).toLowerCase() as Address;
  const estateId = estateIdFor(treasury);
  const edgeId = computeEdgeId(treasury, agent, CHARTERED_UNDER);
  const out = (code: number, steps: Step[], dailyCap: bigint, state: State | null, error?: string): TreasuryOutcome =>
    ({ code, agent, treasury, estateId, steps, dailyCap, state, ...(error ? { error } : {}) });

  if (input.gate && !services) return out(EXIT.usage, [], 0n, null, '--gate needs the federation addresses: --services-json <file> or ESTATE_SERVICES_JSON');
  if (input.run && !relayer) return out(EXIT.usage, [], 0n, null, 'a run needs a relay key (or the vault relayer) that pays gas');

  async function readState(): Promise<State> {
    const [estateAgentDeployed, treasuryDeployed] = await Promise.all([client.isDeployed(agent).catch(() => false), client.isDeployed(treasury).catch(() => false)]);
    const profileRegistered = treasuryDeployed && (await pc.readContract({ address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'isRegistered', args: [treasury] }).catch(() => false)) === true;
    const typeId = profileRegistered ? await pc.readContract({ address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'getBytes32Property', args: [treasury, PREDICATE_ID.agentType] }).catch(() => null) : null;
    const edge = await pc.readContract({ address: RELATIONSHIPS, abi: agentRelationshipAbi, functionName: 'getEdge', args: [edgeId] }).catch(() => null) as { status: number; createdAt: bigint } | null;
    const edgeStatus = edge && Number(edge.createdAt) !== 0 ? Number(edge.status) : 0;
    let payments: State['payments'] = null;
    if (services) {
      const { coin, credits } = services.coin;
      const [balance, e, allowance] = await Promise.all([
        pc.readContract({ address: coin, abi: erc20Abi, functionName: 'balanceOf', args: [treasury] }),
        pc.readContract({ address: credits, abi: estateCreditsAbi, functionName: 'estates', args: [estateId] }),
        pc.readContract({ address: coin, abi: erc20Abi, functionName: 'allowance', args: [treasury, credits] }),
      ]);
      payments = { balance, allowance, onChain: { treasury: e[0], gate: e[1], dailyCap: e[2], onlyKind: e[6] } };
    }
    return { estateAgentDeployed, treasury, treasuryDeployed, profileRegistered, typedTreasury: typeId === AGENT_TYPE_ID.treasury, edgeStatus, payments };
  }

  function report(s: State): void {
    log(`estate:          ${estate}`);
    log(`estate agent:    ${agent}   (salt ${ESTATE_AGENT_SALT} over the estate's interactions key) — ${s.estateAgentDeployed ? 'deployed' : 'NOT deployed'}`);
    log(`org-treasury:    ${getAddress(treasury)}   (salt ${TREASURY_SALT}, parent = the estate agent) — ${s.treasuryDeployed ? 'deployed' : 'not yet'}`);
    log(`  typed treasury: ${s.typedTreasury ? 'yes' : 'no'}   ·   charteredUnder the estate agent: ${EDGE_STATUS[s.edgeStatus] ?? s.edgeStatus}`);
    log(`estate id:       ${estateId}   (the treasury's own address, padded)`);
    if (!s.payments || !services) { log('payments:        not checked — no estate-services config (--services-json <file> or ESTATE_SERVICES_JSON)'); return; }
    const p = s.payments;
    const on = BigInt(p.onChain.treasury) !== 0n;
    log(`${APRIM_SYMBOL} balance:   ${aprim(p.balance)} ${APRIM_SYMBOL}   (coin ${services.coin.coin})`);
    log(`EstateCredits:   ${services.coin.credits} — ${!on ? 'not configured for this estate' : p.onChain.treasury.toLowerCase() !== treasury ? `configured by ANOTHER account ${p.onChain.treasury}` : `configured · gate ${p.onChain.gate} · daily cap ${aprim(p.onChain.dailyCap)} ${APRIM_SYMBOL}${BigInt(p.onChain.onlyKind) === 0n ? '' : ` · only kind ${p.onChain.onlyKind}`}`}`);
    log(`allowance:       ${aprim(p.allowance)} ${APRIM_SYMBOL} to EstateCredits`);
    for (const f of configFindings(services.credits, treasury)) log(`  config: ${f}`);
  }

  /** ONE call as ONE userOp from `sender` (the treasury or the estate agent), signed by the interactions key that
   *  custodies both, and the EntryPoint's verdict read back — a handleOps tx succeeds when the inner call reverted
   *  (add-estate-agent.mts says why, and why never a batch). */
  // The account's next nonce, read straight from the EntryPoint (the gateway may cache a read for a beat).
  const nonceOf = (sender: Address) => pc.readContract({ address: ENTRY_POINT, abi: NONCE_ABI, functionName: 'getNonce', args: [sender, 0n] });
  async function send(sender: Address, call: { to: Address; value?: bigint; data: Hex }, what: string): Promise<void> {
    // Found by fr-estate-4: a userOp built right after the previous one read the OLD nonce through the gateway's cache,
    // and the EntryPoint refused the whole handleOps (AA25 invalid account nonce). Each send waits until the account's
    // nonce has moved past the one it used, and a stale build is rebuilt once.
    let receipt: Awaited<ReturnType<typeof client.submitCallUserOp>>['receipt'] | undefined;
    for (let attempt = 0; ; attempt++) {
      const built = await client.buildCallUserOp({ sender, callData: buildExecuteCallData({ to: call.to, value: call.value ?? 0n, data: call.data }), paymaster: PAYMASTER });
      const used = BigInt(built.userOp.nonce);
      const now = await nonceOf(sender).catch(() => used);
      if (now !== used && attempt < 5) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      built.userOp.signature = await custodian.signMessage({ message: { raw: built.userOpHash } });
      try {
        ({ receipt } = await client.submitCallUserOp(built.userOp, relayer!));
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
  }

  let state: State;
  try { state = await readState(); } catch (e) { return out(EXIT.failed, [], 0n, null, `reading the chain failed: ${(e as Error).message.slice(0, 300)}`); }
  report(state);
  const p = plan(state, input);
  if (!p.ok) return out(p.code, [], 0n, state, p.error);
  const dailyCap = p.dailyCap;
  const text: Record<Step, string> = {
    'deploy-treasury': 'deploy the treasury',
    'register-profile': 'register the treasury\'s profile',
    'declare-treasury-type': 'declare it a treasury (atl:agentType)',
    'propose-edge': 'propose charteredUnder (as the treasury)',
    'confirm-edge': 'confirm charteredUnder (as the estate agent)',
    'activate-edge': 'activate charteredUnder',
    'configure-payments': `configure EstateCredits (gate ${input.gate}, daily cap ${aprim(dailyCap)} ${APRIM_SYMBOL}, any listed service)`,
    'set-allowance': `set the allowance to ${aprim(input.limit ?? 0n)} ${APRIM_SYMBOL}`,
  };
  for (const n of p.notes) log(`note: ${n}`);
  if (!p.steps.length) { log('\nnothing to do'); return out(EXIT.ok, [], dailyCap, state); }
  log(`\n${input.run ? 'doing' : 'would do (--run)'}:`);
  for (const s of p.steps) log(`  · ${text[s]}`);
  if (!input.run) return out(EXIT.ok, p.steps, dailyCap, state);

  async function doStep(step: Step): Promise<void> {
    switch (step) {
      case 'deploy-treasury': {
        if (!input.relayKey || input.custodian) throw new Error('the treasury is not deployed, and deploying it needs the estate\'s original interactions key, which vault-custody retired: rebuild the estate');
        await client.createAgentAccountFromPrivateKey(treasurySpec, input.relayKey!);
        // The gateway caches reads: a just-created address reads as undeployed for a beat. Retry the SAME read.
        for (let i = 0; i < 10; i++) { if (await client.isDeployed(treasury).catch(() => false)) { log(`  ${text[step]}: done`); return; } await new Promise((r) => setTimeout(r, 1500)); }
        throw new Error('the treasury deploy did not take — stopping rather than writing to an account that is not there');
      }
      case 'register-profile': {
        const [register] = buildDeclareAgentTypeCalls({ profileResolver: PROFILE_RESOLVER, agent: treasury, agentType: 'treasury', registered: false, displayName: `${estate} estate treasury` });
        return send(treasury, register!, text[step]);
      }
      case 'declare-treasury-type': {
        // Registered by now (the step before, or earlier): the typed setter is onlyRegistered, so it goes alone.
        for (const c of buildDeclareAgentTypeCalls({ profileResolver: PROFILE_RESOLVER, agent: treasury, agentType: 'treasury', registered: true })) await send(treasury, c, text[step]);
        return;
      }
      case 'propose-edge': return send(treasury, buildProposeEdgeCall({ relationships: RELATIONSHIPS, subject: treasury, object: agent, relationshipType: CHARTERED_UNDER }), text[step]);
      case 'confirm-edge': return send(agent, buildConfirmEdgeCall({ relationships: RELATIONSHIPS, edgeId }), text[step]);
      case 'activate-edge': return send(agent, buildActivateEdgeCall({ relationships: RELATIONSHIPS, edgeId }), text[step]);
      case 'configure-payments': return send(treasury, buildConfigureCall(services!.coin.credits, estateId, input.gate!, dailyCap), text[step]);
      case 'set-allowance': return send(treasury, buildAllowanceCall(services!.coin.coin, services!.coin.credits, input.limit!), text[step]);
    }
  }

  log('');
  try { for (const s of p.steps) await doStep(s); } catch (e) { return out(EXIT.failed, p.steps, dailyCap, state, (e as Error).message.slice(0, 400)); }

  // The check: read again, and nothing may be left to do (with the SAME wanted values, so a null stays "as it is").
  const after = await readState();
  const left = plan(after, input);
  if (!left.ok || left.steps.length) return out(EXIT.failed, p.steps, dailyCap, after, `after the run the chain still disagrees: ${left.ok ? left.steps.join(', ') : left.error}`);
  log(`\ndone. The estate's treasury is ${getAddress(treasury)}; its estate id ${estateId}.`);
  return out(EXIT.ok, p.steps, dailyCap, after);
}
