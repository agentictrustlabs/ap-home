// THE ESTATE AGENT'S OWN TREASURY, AND ESTATE PAYMENTS FROM IT (spec 460 §0b′) — signed with the estate's own keys.
//
// The estate agent (add-estate-agent.mts: salt 2 over the estate's interactions key) is the estate. What it pays with
// is a treasury of its own: an `org-treasury` whose parent is the estate agent, made the way a Home makes an
// organization's treasury — the same factory, custodied by the same credential as its parent, typed `treasury` on its
// profile, and recorded as the parent's by the public `ap:charteredUnder` edge (proposed by the treasury, confirmed by
// the estate agent, activated), which is what the Home and the Ask read to answer "whose treasury is this?". It is
// salt 3 over the interactions key, so a re-run finds the one it made.
//
// Then, with `--gate`, the treasury turns on estate payments, as itself:
//   EstateCredits.configure(estate, gate, dailyCap, 0)   estate = the treasury's own address padded to 32 bytes —
//                                                        the only id configure accepts from it (no squatting);
//   APrim.approve(EstateCredits, limit)                  the most it can ever pay, revocable (approve 0).
// The Home's estate-services config then names this treasury (`credits.treasury`; `credits.estateId` left out so it
// defaults to the same padded address), and its gate signs each payment.
//
// --check (the default) only reads. --run does what is missing and nothing else: an existing treasury is reused, an
// ACTIVE edge is left alone, a configuration already equal is not rewritten, and the allowance is set only when it is
// not exactly --limit. Reads the estate's keys from ESTATE_ENV_FILE or `.estate-<estate>.local` and never prints a key.
// Exit: 0 done (or nothing to do) · 1 a write failed or the chain disagrees · 2 usage · 3 the estate agent is missing.
//
//   ESTATE_ENV_FILE=/path/to/.estate-<estate>.local [RPC_URL=…] [RELAY_PRIVATE_KEY_FILE=…] [DEPLOYMENT_FILE=…] \
//   ESTATE_SERVICES_JSON="$(cat services.json)" \
//   npx tsx scripts/estate-treasury.mts --estate <id> [--services-json <file>] [--gate 0x…] [--daily-cap 1000] [--limit 100000] [--check | --run]

import { existsSync, readFileSync } from 'node:fs';
import { AgentAccountClient, buildExecuteCallData } from '@agenticprimitives/agent-account';
import { AGENT_TYPE_ID, PREDICATE_ID, agentProfileResolverTypeAbi, buildDeclareAgentTypeCalls } from '@agenticprimitives/agent-naming';
import { RELATIONSHIP_TYPE, agentRelationshipAbi, buildActivateEdgeCall, buildConfirmEdgeCall, buildProposeEdgeCall, computeEdgeId, type RelationshipType } from '@agenticprimitives/agent-relationships';
import { getDeployments } from '@agenticprimitives/contracts/deployments';
import { createPublicClient, decodeEventLog, getAddress, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { APRIM_SYMBOL, aprim, buildAllowanceCall, buildConfigureCall, erc20Abi, estateCreditsAbi, parseEstateServicesConfig, type EstateServicesConfig } from '../apps/home/src/lib/estate-services';
import { EDGE_STATUS, ESTATE_AGENT_SALT, EXIT, TREASURY_SALT, USAGE, configFindings, estateIdFor, parseOptions, plan, type Options, type State, type Step } from './lib/estate-treasury.mts';

let opts: Options;
try { opts = parseOptions(process.argv.slice(2)); } catch (e) { console.error(`${(e as Error).message}\n${USAGE}`); process.exit(EXIT.usage); }
const { estate } = opts;

// Addresses default from the pinned deployment record (DEPLOYMENT, default faithchain); a town not in the published
// package hands its record over as DEPLOYMENT_FILE — as add-estate-agent.mts does.
const DEP = (process.env.DEPLOYMENT_FILE
  ? JSON.parse(readFileSync(process.env.DEPLOYMENT_FILE, 'utf8'))
  : getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never)) as unknown as Record<string, `0x${string}`>;

// The estate's keys live in the operator checkout (ESTATE_ENV_FILE), never in a worktree. RPC_URL / CHAIN_ID /
// RELAY_PRIVATE_KEY_FILE in the process env win over the file.
const file = process.env.ESTATE_ENV_FILE ?? `.estate-${estate}.local`;
if (!existsSync(file)) { console.error(`${file} not found — this estate's keys are not on this machine, so its agent cannot sign here (set ESTATE_ENV_FILE)`); process.exit(EXIT.usage); }
const env = Object.fromEntries(
  readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^'(.*)'$/, '$1')]; }),
) as Record<string, string>;
const RPC = process.env.RPC_URL ?? env.RPC_URL;
const relayFile = (process.env.RELAY_PRIVATE_KEY_FILE ?? '').replace(/^~/, process.env.HOME ?? '');
const relay = (relayFile ? readFileSync(relayFile, 'utf8').trim() : env.A2A_MASTER_PRIVATE_KEY) as Hex;
const interactions = env.A2A_INTERACTIONS_SESSION_PRIVATE_KEY as Hex;
if (!RPC || !interactions) { console.error(`${file} does not carry RPC_URL and the interactions key`); process.exit(EXIT.usage); }
if (opts.run && !relay) { console.error(`--run needs a relay key that pays gas: RELAY_PRIVATE_KEY_FILE, or A2A_MASTER_PRIVATE_KEY in ${file}`); process.exit(EXIT.usage); }

// The federation's addresses, in the Home's own ESTATE_SERVICES_JSON shape (apps/home/src/lib/estate-services.ts).
const CHAIN_ID = Number(process.env.CHAIN_ID ?? env.CHAIN_ID ?? 34348);
let services: EstateServicesConfig | null = null;
try {
  const raw = opts.servicesJsonFile ? readFileSync(opts.servicesJsonFile, 'utf8') : process.env.ESTATE_SERVICES_JSON;
  services = parseEstateServicesConfig(raw, CHAIN_ID);
} catch (e) { console.error(`estate-services config: ${(e as Error).message}`); process.exit(EXIT.usage); }
if (opts.gate && !services) { console.error('--gate needs the federation addresses: --services-json <file> or ESTATE_SERVICES_JSON'); process.exit(EXIT.usage); }

const ENTRY_POINT = DEP.entryPoint as Address;
const FACTORY = DEP.agentAccountFactory as Address;
const PROFILE_RESOLVER = (env.PROFILE_RESOLVER ?? DEP.agentProfileResolver) as Address;
const PAYMASTER = (env.PAYMASTER ?? DEP.smartAgentPaymaster) as Address;
const RELATIONSHIPS = (env.AGENT_RELATIONSHIP ?? DEP.agentRelationship) as Address;
const CHARTERED_UNDER = RELATIONSHIP_TYPE.CHARTERED_UNDER as RelationshipType;

const chain = { id: CHAIN_ID, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
const pc = createPublicClient({ chain, transport: http(RPC) });
const client = new AgentAccountClient({ rpcUrl: RPC, chainId: CHAIN_ID, entryPoint: ENTRY_POINT, factory: FACTORY });

const custodian = privateKeyToAccount(interactions);
const agentSpec = { custodians: [custodian.address] as readonly Address[], salt: ESTATE_AGENT_SALT };
const treasurySpec = { custodians: [custodian.address] as readonly Address[], salt: TREASURY_SALT };
const agent = (await client.getAddressForAgentAccount(agentSpec)) as Address;
const treasury = ((await client.getAddressForAgentAccount(treasurySpec)) as Address).toLowerCase() as Address;
const estateId = estateIdFor(treasury);
const edgeId = computeEdgeId(treasury, agent, CHARTERED_UNDER);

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
  console.log(`estate:          ${estate}`);
  console.log(`estate agent:    ${agent}   (salt ${ESTATE_AGENT_SALT} over the estate's interactions key) — ${s.estateAgentDeployed ? 'deployed' : 'NOT deployed'}`);
  console.log(`org-treasury:    ${getAddress(treasury)}   (salt ${TREASURY_SALT}, parent = the estate agent) — ${s.treasuryDeployed ? 'deployed' : 'not yet'}`);
  console.log(`  typed treasury: ${s.typedTreasury ? 'yes' : 'no'}   ·   charteredUnder the estate agent: ${EDGE_STATUS[s.edgeStatus] ?? s.edgeStatus}`);
  console.log(`estate id:       ${estateId}   (the treasury's own address, padded)`);
  if (!s.payments || !services) { console.log('payments:        not checked — no estate-services config (--services-json <file> or ESTATE_SERVICES_JSON)'); return; }
  const p = s.payments;
  const on = BigInt(p.onChain.treasury) !== 0n;
  console.log(`${APRIM_SYMBOL} balance:   ${aprim(p.balance)} ${APRIM_SYMBOL}   (coin ${services.coin.coin})`);
  console.log(`EstateCredits:   ${services.coin.credits} — ${!on ? 'not configured for this estate' : p.onChain.treasury.toLowerCase() !== treasury ? `configured by ANOTHER account ${p.onChain.treasury}` : `configured · gate ${p.onChain.gate} · daily cap ${aprim(p.onChain.dailyCap)} ${APRIM_SYMBOL}${BigInt(p.onChain.onlyKind) === 0n ? '' : ` · only kind ${p.onChain.onlyKind}`}`}`);
  console.log(`allowance:       ${aprim(p.allowance)} ${APRIM_SYMBOL} to EstateCredits`);
  for (const f of configFindings(services.credits, treasury)) console.log(`  config: ${f}`);
}

const OP_EVENT = { type: 'event', name: 'UserOperationEvent', inputs: [
  { name: 'userOpHash', type: 'bytes32', indexed: true }, { name: 'sender', type: 'address', indexed: true },
  { name: 'paymaster', type: 'address', indexed: true }, { name: 'nonce', type: 'uint256' },
  { name: 'success', type: 'bool' }, { name: 'actualGasCost', type: 'uint256' }, { name: 'actualGasUsed', type: 'uint256' }] } as const;

/** ONE call as ONE userOp from `sender` (the treasury or the estate agent), signed by the interactions key that
 *  custodies both, and the EntryPoint's verdict read back — a handleOps tx succeeds when the inner call reverted
 *  (add-estate-agent.mts says why, and why never a batch). */
async function send(sender: Address, call: { to: Address; value?: bigint; data: Hex }, what: string): Promise<void> {
  const built = await client.buildCallUserOp({ sender, callData: buildExecuteCallData({ to: call.to, value: call.value ?? 0n, data: call.data }), paymaster: PAYMASTER });
  built.userOp.signature = await custodian.signMessage({ message: { raw: built.userOpHash } });
  const { receipt } = await client.submitCallUserOp(built.userOp, privateKeyToAccount(relay));
  let ok: boolean | null = null;
  for (const log of receipt.logs) { try { ok = decodeEventLog({ abi: [OP_EVENT], data: log.data, topics: log.topics }).args.success as boolean; } catch { /* another event */ } }
  if (receipt.status !== 'success' || ok === false) throw new Error(`${what}: reverted (tx ${receipt.transactionHash})`);
  console.log(`  ${what}: done (tx ${receipt.transactionHash})`);
}

const STEP_TEXT: Record<Step, string> = {
  'deploy-treasury': 'deploy the treasury',
  'register-profile': 'register the treasury\'s profile',
  'declare-treasury-type': 'declare it a treasury (atl:agentType)',
  'propose-edge': 'propose charteredUnder (as the treasury)',
  'confirm-edge': 'confirm charteredUnder (as the estate agent)',
  'activate-edge': 'activate charteredUnder',
  'configure-payments': `configure EstateCredits (gate ${opts.gate}, daily cap ${aprim(opts.dailyCap)} ${APRIM_SYMBOL}, any listed service)`,
  'set-allowance': `set the allowance to ${aprim(opts.limit)} ${APRIM_SYMBOL}`,
};

async function doStep(step: Step): Promise<void> {
  switch (step) {
    case 'deploy-treasury': {
      await client.createAgentAccountFromPrivateKey(treasurySpec, relay);
      // The gateway caches reads: a just-created address reads as undeployed for a beat. Retry the SAME read.
      for (let i = 0; i < 10; i++) { if (await client.isDeployed(treasury).catch(() => false)) { console.log(`  ${STEP_TEXT[step]}: done`); return; } await new Promise((r) => setTimeout(r, 1500)); }
      throw new Error('the treasury deploy did not take — stopping rather than writing to an account that is not there');
    }
    case 'register-profile': {
      const [register] = buildDeclareAgentTypeCalls({ profileResolver: PROFILE_RESOLVER, agent: treasury, agentType: 'treasury', registered: false, displayName: `${estate} estate treasury` });
      return send(treasury, register!, STEP_TEXT[step]);
    }
    case 'declare-treasury-type': {
      // Registered by now (the step before, or earlier): the typed setter is onlyRegistered, so it goes alone.
      for (const c of buildDeclareAgentTypeCalls({ profileResolver: PROFILE_RESOLVER, agent: treasury, agentType: 'treasury', registered: true })) await send(treasury, c, STEP_TEXT[step]);
      return;
    }
    case 'propose-edge': return send(treasury, buildProposeEdgeCall({ relationships: RELATIONSHIPS, subject: treasury, object: agent, relationshipType: CHARTERED_UNDER }), STEP_TEXT[step]);
    case 'confirm-edge': return send(agent, buildConfirmEdgeCall({ relationships: RELATIONSHIPS, edgeId }), STEP_TEXT[step]);
    case 'activate-edge': return send(agent, buildActivateEdgeCall({ relationships: RELATIONSHIPS, edgeId }), STEP_TEXT[step]);
    case 'configure-payments': return send(treasury, buildConfigureCall(services!.coin.credits, estateId, opts.gate!, opts.dailyCap), STEP_TEXT[step]);
    case 'set-allowance': return send(treasury, buildAllowanceCall(services!.coin.coin, services!.coin.credits, opts.limit), STEP_TEXT[step]);
  }
}

let state: State;
try { state = await readState(); } catch (e) { console.error(`reading the chain failed: ${(e as Error).message.slice(0, 300)}`); process.exit(EXIT.failed); }
report(state);
const p = plan(state, opts);
if (!p.ok) { console.error(`\n${p.error}`); process.exit(p.code); }
for (const n of p.notes) console.log(`note: ${n}`);
if (!p.steps.length) { console.log('\nnothing to do'); process.exit(EXIT.ok); }
console.log(`\n${opts.run ? 'doing' : 'would do (--run)'}:`);
for (const s of p.steps) console.log(`  · ${STEP_TEXT[s]}`);
if (!opts.run) process.exit(EXIT.ok);

console.log('');
try { for (const s of p.steps) await doStep(s); } catch (e) { console.error(`  ${(e as Error).message.slice(0, 400)}`); process.exit(EXIT.failed); }

const after = await readState();
const left = plan(after, opts);
if (!left.ok || left.steps.length) { console.error(`\nafter the run the chain still disagrees: ${left.ok ? left.steps.join(', ') : left.error}`); process.exit(EXIT.failed); }
console.log(`\ndone. The estate's treasury is ${getAddress(treasury)}; its estate id ${estateId}.`);
if (services) for (const f of configFindings(services.credits, treasury)) console.log(`>>> the Home's ESTATE_SERVICES_JSON: ${f}`);
