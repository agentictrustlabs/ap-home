// THE ESTATE'S OWN AGENT — the agent that IS this estate, and says where its Home is.
//
// Every estate on a chain shares the name registry, so a name like `maya.me` resolves the same for all of
// them and nothing says WHICH Home custodies her. That gap is not cosmetic: a sign-in at the wrong Home
// does not fail, it derives a different Smart Agent for the same credential. So each estate gets an agent
// of its own with a name (`<estate>.estate`), each person's agent declares that NAME in `atl:estate`, and
// this agent carries the Home's URL in `atl:homepage`. The name is stable; the URL moves.
//
// This script does the estate's half, with the estate's OWN keys (never the deployer's):
//   1. derive + deploy the estate agent (salt 2 over the estate's interactions key, beside the two service
//      agents bootstrap-estate.mts deploys — same custodian, same mechanism);
//   2. register its profile and set `atl:homepage` to the Home, signed by that agent itself.
// Registering the NAME is the town's half and needs the root owner (the deployer):
//   ESTATE_LABEL=<estate> ESTATE_AGENT=<the address printed here> \
//     forge script script/AddEstateName.s.sol:AddEstateName …   (agenticprimitives/packages/contracts)
//
// Idempotent throughout: an already-deployed agent is reused, and a homepage already equal to this one is
// not rewritten. Reads the estate's keys from `.estate-<estate>.local` — never prints them.
//
//   npx tsx scripts/add-estate-agent.mts --estate impact-agent --home https://imb-home.vercel.app [--dry-run]

import { existsSync, readFileSync } from 'node:fs';
import { AgentAccountClient, buildExecuteCallData } from '@agenticprimitives/agent-account';
import { agentProfileResolverTypeAbi, PREDICATE_ID } from '@agenticprimitives/agent-naming';
import { estateTypeCalls } from './estate-oneclick/estate-agent-type.mts';
import { zeroHash } from 'viem';
import { buildRegisterProfileCall } from '@agenticprimitives/agent-profile';
import { createPublicClient, decodeEventLog, encodeFunctionData, http, keccak256, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getDeployments } from '@ap-home/deployments';
import { paymasterServiceOf, withPaymasterService } from '../apps/shared/src/paymaster-service.ts';
import { CHAIN_POLL_MS } from './lib/chain-poll.mts';
// Addresses default from the pinned deployment record (DEPLOYMENT, default faithchain), never a hard-coded generation:
// a generation-1 literal here kept chartering against a factory the estate had left (spec 445 estate reset, 2026-11-11).
// A town not in the published package (one that publishes a descriptor) hands its record over as DEPLOYMENT_FILE.
const DEP = (process.env.DEPLOYMENT_FILE
  ? JSON.parse(readFileSync(process.env.DEPLOYMENT_FILE, 'utf8'))
  : getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never)) as unknown as Record<string, `0x${string}`>;

const arg = (k: string): string | undefined => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const estate = arg('estate');
const home = (arg('home') ?? '').trim();
const dry = process.argv.includes('--dry-run');
if (!estate || !home) { console.error('usage: add-estate-agent.mts --estate <id> --home <https://…> [--dry-run]'); process.exit(1); }
if (!/^https:\/\/[^\s/]+/.test(home)) { console.error('--home must be an https origin'); process.exit(1); }

// ESTATE_ENV_FILE: the estate's keys live in the operator checkout, not in a worktree. RPC_URL / CHAIN_ID /
// RELAY_PRIVATE_KEY_FILE in the process env win over the file (the relay must hold gas on the chain it charters on).
const file = process.env.ESTATE_ENV_FILE ?? `.estate-${estate}.local`;
if (!existsSync(file)) { console.error(`${file} not found — this estate's keys are not on this machine, so its agent cannot sign here`); process.exit(1); }
const env = Object.fromEntries(
  readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^'(.*)'$/, '$1')]; }),
) as Record<string, string>;

const RPC = process.env.RPC_URL ?? env.RPC_URL;
const relayFile = (process.env.RELAY_PRIVATE_KEY_FILE ?? '').replace(/^~/, process.env.HOME ?? '');
const relay = (relayFile ? readFileSync(relayFile, 'utf8').trim() : env.A2A_MASTER_PRIVATE_KEY) as Hex;
const interactions = env.A2A_INTERACTIONS_SESSION_PRIVATE_KEY as Hex;
if (!RPC || !relay || !interactions) { console.error(`${file} does not carry RPC_URL + the relay and interactions keys`); process.exit(1); }

const CHAIN_ID = Number(process.env.CHAIN_ID ?? env.CHAIN_ID ?? 34348);
const ENTRY_POINT = DEP.entryPoint as Address;
const FACTORY = DEP.agentAccountFactory as Address;
const PROFILE_RESOLVER = (env.PROFILE_RESOLVER ?? DEP.agentProfileResolver) as Address;
const PAYMASTER = (env.PAYMASTER ?? DEP.smartAgentPaymaster) as Address;
const ATL_HOMEPAGE = keccak256(toBytes('atl:homepage'));

const RESOLVER_ABI = [
  { type: 'function', name: 'isRegistered', stateMutability: 'view', inputs: [{ name: 'agent', type: 'address' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'getStringProperty', stateMutability: 'view', inputs: [{ name: 'agent', type: 'address' }, { name: 'predicate', type: 'bytes32' }], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'setStringProperty', stateMutability: 'nonpayable', inputs: [{ name: 'agent', type: 'address' }, { name: 'predicate', type: 'bytes32' }, { name: 'value', type: 'string' }], outputs: [] },
  { type: 'function', name: 'register', stateMutability: 'nonpayable', inputs: [{ name: 'agent', type: 'address' }, { name: 'displayName', type: 'string' }, { name: 'description', type: 'string' }, { name: 'agentKind', type: 'bytes32' }, { name: 'profileSchemaURI', type: 'string' }], outputs: [] },
] as const;

const chain = { id: CHAIN_ID, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(RPC) });
// PAYMASTER_SERVICE=chain-gateway (the build sets it from the town's record): the town's gateway signs each op's
// paymaster data (ERC-7677), asked with this estate's own RPC token. Unset: as before.
const client = withPaymasterService(new AgentAccountClient({ pollingIntervalMs: CHAIN_POLL_MS, rpcUrl: RPC, chainId: CHAIN_ID, entryPoint: ENTRY_POINT, factory: FACTORY }), { setting: paymasterServiceOf(process.env), rpcUrl: RPC });

const custodian = privateKeyToAccount(interactions).address;
const spec = { custodians: [custodian] as readonly Address[], salt: 2n };
const agent = await client.getAddressForAgentAccount(spec);
console.log(`estate:        ${estate}`);
console.log(`estate agent:  ${agent}   (salt 2 over the estate's interactions key)`);
console.log(`home:          ${home}`);

const deployed = await client.isDeployed(agent).catch(() => false);
if (!deployed) {
  if (dry) console.log('would deploy the estate agent');
  else {
    console.log('deploying the estate agent…');
    await client.createAgentAccountFromPrivateKey(spec, relay);
    // The gateway caches reads: a just-created address reads as undeployed for a beat. Retry the SAME
    // call rather than reaching for another mechanism (ADR-0013).
    let now = false;
    for (let i = 0; i < 10 && !now; i++) { now = await client.isDeployed(agent).catch(() => false); if (!now) await new Promise((r) => setTimeout(r, 1500)); }
    if (!now) { console.error('  the deploy did not take — stopping rather than naming an account that is not there'); process.exit(1); }
    console.log('  deployed');
  }
} else console.log('estate agent already deployed');

const registered = deployed && await pc.readContract({ address: PROFILE_RESOLVER, abi: RESOLVER_ABI, functionName: 'isRegistered', args: [agent] });
const current = registered ? await pc.readContract({ address: PROFILE_RESOLVER, abi: RESOLVER_ABI, functionName: 'getStringProperty', args: [agent, ATL_HOMEPAGE] }) : '';
const typeId = registered ? await pc.readContract({
  address: PROFILE_RESOLVER, abi: agentProfileResolverTypeAbi, functionName: 'getBytes32Property', args: [agent, PREDICATE_ID.agentType],
}) : zeroHash;
const typeCalls = estateTypeCalls(PROFILE_RESOLVER, agent, typeId);
const changeHome = String(current).trim() !== home;
if (!changeHome && !typeCalls.length) { console.log('estate profile and homepage already set'); process.exit(0); }

const register = registered ? null : buildRegisterProfileCall({ profileResolver: PROFILE_RESOLVER, agent, displayName: `${estate} estate`, description: `The ${estate} estate: its Home and the people under it.` });
const setHomepage = { to: PROFILE_RESOLVER, value: 0n, data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: 'setStringProperty', args: [agent, ATL_HOMEPAGE, home] }) };
if (typeCalls.length) console.log(dry ? 'would declare the estate service' : 'declaring the estate service');
if (changeHome) console.log(`${dry ? 'would write' : 'writing'} atl:homepage = ${home}${register ? ' (registering the profile first)' : ''}`);
if (dry) process.exit(0);

const custodianAccount = privateKeyToAccount(interactions);
const bundler = privateKeyToAccount(relay);
const OP_EVENT = { type: 'event', name: 'UserOperationEvent', inputs: [
  { name: 'userOpHash', type: 'bytes32', indexed: true }, { name: 'sender', type: 'address', indexed: true },
  { name: 'paymaster', type: 'address', indexed: true }, { name: 'nonce', type: 'uint256' },
  { name: 'success', type: 'bool' }, { name: 'actualGasCost', type: 'uint256' }, { name: 'actualGasUsed', type: 'uint256' }] } as const;

/** ONE call as ONE userOp, and the ENTRYPOINT'S verdict read back.
 *
 *  Two reasons it is one call per op rather than a batch. A 4337 `handleOps` transaction SUCCEEDS when
 *  the call inside the account reverted — the EntryPoint catches it and says so in
 *  `UserOperationEvent.success` — so a script that reads only the tx status reports writes that never
 *  happened (this one did, twice, before the check below). And `setStringProperty` is `onlyRegistered`:
 *  batched behind `register` it reverted `NotRegistered()`, where sequenced ops each see the state the
 *  one before them left. */
async function send(call: { to: Address; value: bigint; data: Hex }, what: string): Promise<void> {
  const built = await client.buildCallUserOp({ sender: agent, callData: buildExecuteCallData(call), paymaster: PAYMASTER });
  built.userOp.signature = await custodianAccount.signMessage({ message: { raw: built.userOpHash } });
  const { receipt } = await client.submitCallUserOp(built.userOp, bundler);
  if (receipt.status !== 'success') { console.error(`  ${what}: the transaction reverted (tx ${receipt.transactionHash})`); process.exit(1); }
  let ok: boolean | null = null;
  for (const log of receipt.logs) {
    try { ok = decodeEventLog({ abi: [OP_EVENT], data: log.data, topics: log.topics }).args.success as boolean; } catch { /* another event */ }
  }
  if (ok === false) { console.error(`  ${what}: the userOp reverted inside the account (tx ${receipt.transactionHash})`); process.exit(1); }
  console.log(`  ${what}: done`);
}

try {
  if (register) await send({ to: register.to, value: register.value ?? 0n, data: register.data }, 'register the profile');
  for (const c of typeCalls) await send({ to: c.to as Address, value: c.value ?? 0n, data: c.data as Hex }, 'declare the estate service');
  if (changeHome) await send(setHomepage, 'set atl:homepage');
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  // A revert here most often means the predicate is not an ACTIVE term: setStringProperty is
  // predicate-active-checked against the OntologyTermRegistry.
  console.error('  the write failed:', msg.slice(0, 400));
  process.exit(1);
}
const after = await pc.readContract({ address: PROFILE_RESOLVER, abi: RESOLVER_ABI, functionName: 'getStringProperty', args: [agent, ATL_HOMEPAGE] }).catch(() => '');
console.log(`  atl:homepage now: ${String(after) || '(unreadable — check the tx)'}`);
console.log('');
console.log(`>>> next, as the town (naming.svc is the .estate root's delegate; the clerk signs):`);
console.log(`    npx tsx scripts/add-estate-name.mts --estate ${estate} --agent ${agent}`);
console.log(`    (before the root's owner delegates to naming.svc, the owner runs AddEstateName.s.sol instead)`);
console.log(`>>> then set NEXT_PUBLIC_ESTATE_NAME=${estate}.estate on this estate's Home and redeploy it.`);
