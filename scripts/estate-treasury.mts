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
// The work itself is scripts/lib/estate-treasury-chain.mts (`estateTreasury`), which the one-click build's `federation`
// step calls too; this file reads the command line and the estate's file and hands them over.
// Exit: 0 done (or nothing to do) · 1 a write failed or the chain disagrees · 2 usage · 3 the estate agent is missing.
//
//   ESTATE_ENV_FILE=/path/to/.estate-<estate>.local [RPC_URL=…] [RELAY_PRIVATE_KEY_FILE=…] [DEPLOYMENT_FILE=…] \
//   ESTATE_SERVICES_JSON="$(cat services.json)" \
//   npx tsx scripts/estate-treasury.mts --estate <id> [--services-json <file>] [--gate 0x…] [--daily-cap 1000] [--limit 100000] [--check | --run]

import { existsSync, readFileSync } from 'node:fs';
import { getDeployments } from '@agenticprimitives/contracts/deployments';
import type { Hex } from 'viem';
import { parseEstateServicesConfig, type EstateServicesConfig } from '../apps/home/src/lib/estate-services';
import { EXIT, USAGE, configFindings, parseOptions, type Options } from './lib/estate-treasury.mts';
import { estateTreasury } from './lib/estate-treasury-chain.mts';
import { paymasterServiceOf } from '../apps/shared/src/paymaster-service.ts';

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

const r = await estateTreasury({
  estate, rpcUrl: RPC, chainId: CHAIN_ID, deployment: DEP, interactionsKey: interactions, ...(relay ? { relayKey: relay } : {}), services,
  paymasterService: paymasterServiceOf(process.env), // PAYMASTER_SERVICE=chain-gateway: the town's gateway signs each op's paymaster data
  gate: opts.gate, dailyCap: opts.dailyCap, limit: opts.limit, run: opts.run,
  overrides: { profileResolver: env.PROFILE_RESOLVER, paymaster: env.PAYMASTER, relationships: env.AGENT_RELATIONSHIP },
}).catch((e: Error) => { console.error(`reading the chain failed: ${e.message.split('\n')[0]!.slice(0, 300)}`); process.exit(EXIT.failed); });
if (r.error) console.error(`\n${r.error}`);
if (r.code === EXIT.ok && opts.run && r.steps.length && services) for (const f of configFindings(services.credits, r.treasury)) console.log(`>>> the Home's ESTATE_SERVICES_JSON: ${f}`);
process.exit(r.code);
