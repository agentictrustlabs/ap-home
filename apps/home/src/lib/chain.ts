// The chain + contract table this Home build targets. Selectable per build so the SAME app runs against
// faithnet, a second estate's chain, or a local chain (anvil) for development and e2e.
//
// THERE IS NO DEFAULT CHAIN (2026-10-14, owner's instruction; ADR-0013 — no silent fallbacks). This file
// used to fall back to Base Sepolia when `NEXT_PUBLIC_CHAIN_ID` was unset, and a delegation digest is
// signed over the chain id and THAT chain's DelegationManager — so an operator script run without the env
// issued four wires for a chain the estate had left behind. They looked perfect and were refused at the
// vault door as `invalid_invocation_proof`, which is that door's catch-all for any failure in the whole
// authority chain. A chain id is not a preference with a sensible default; it is part of what a signature
// MEANS. Unset is an error, said here, once, at module load.
//
// Selection (all build-time; NEXT_PUBLIC_* is inlined into the client bundle):
//   NEXT_PUBLIC_CHAIN_ID        chain id — REQUIRED unless NEXT_PUBLIC_CONTRACTS_JSON carries chainId
//   NEXT_PUBLIC_RPC_URL         browser-side RPC default (server code still prefers env.RPC_URL)
//   NEXT_PUBLIC_CONTRACTS_JSON  a `deployments-<network>.json` document as ONE JSON string. Local
//                               deployments are machine-specific and gitignored, so they are injected
//                               here rather than imported — `scripts/gen-dev-vars.ts` writes it.
//
// Reviewed public records are maintained in deployments/ independently of npm ABI releases.

import { movedAddresses, type MovedAddresses } from './renewed-permission';
import frontRange from '../../../../deployments/json/fr-town-2.json';
import hn from '../../../../deployments/json/hn-town.json';
import { contractsGenerationOf } from '@agenticprimitives/agent-account';
import { defineChain, type Chain } from 'viem';
import { baseSepolia } from 'viem/chains';
import type { Address } from '@agenticprimitives/types';
import type { OversightContracts } from '@ap-home/shared';
import { CONTRACTS as BASE_SEPOLIA } from '@ap-home/deployments/base-sepolia';
import { CONTRACTS as FAITHCHAIN } from '@ap-home/deployments/faithchain';
import { CONTRACTS as FAITHCHAIN_5 } from '@ap-home/deployments/faithchain-5';

type DeploymentsDoc = Record<string, string | number | undefined> & { chainId?: number; deploymentEpoch?: string };

function parseInjected(raw: string | undefined): DeploymentsDoc | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as DeploymentsDoc;
    return d && typeof d === 'object' ? d : null;
  } catch {
    throw new Error('NEXT_PUBLIC_CONTRACTS_JSON is not valid JSON');
  }
}

const INJECTED = parseInjected(process.env.NEXT_PUBLIC_CONTRACTS_JSON);

const DECLARED_CHAIN_ID = process.env.NEXT_PUBLIC_CHAIN_ID?.trim() || (INJECTED?.chainId != null ? String(INJECTED.chainId) : '');
if (!DECLARED_CHAIN_ID) {
  throw new Error(
    'NEXT_PUBLIC_CHAIN_ID is unset and NEXT_PUBLIC_CONTRACTS_JSON carries no chainId. There is no default: '
    + 'a chain id is part of what a signature means, and a wrong one is refused with nothing useful to say. '
    + 'Set NEXT_PUBLIC_CHAIN_ID for this build (faithchain is 34348).',
  );
}
export const CHAIN_ID: number = Number(DECLARED_CHAIN_ID);
if (!Number.isInteger(CHAIN_ID) || CHAIN_ID <= 0) throw new Error(`NEXT_PUBLIC_CHAIN_ID is not a positive integer: ${DECLARED_CHAIN_ID}`);

/** RPC default. Per-chain and never a fallback: the Base Sepolia branch applies only when this build IS
 *  on Base Sepolia. Override with RPC_URL (server) / NEXT_PUBLIC_RPC_URL (browser). */
export const DEFAULT_RPC_URL: string =
  process.env.NEXT_PUBLIC_RPC_URL || (CHAIN_ID === baseSepolia.id ? 'https://sepolia.base.org' : 'http://127.0.0.1:8545');

/** The viem Chain object every client in this app should be built with (never `baseSepolia` directly:
 *  a client whose chain id differs from the node's signs transactions the node rejects). */
export const CHAIN: Chain =
  CHAIN_ID === baseSepolia.id
    ? baseSepolia
    : defineChain({
        id: CHAIN_ID,
        name: `chain-${CHAIN_ID}`,
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [DEFAULT_RPC_URL] } },
      });

/** CAIP-2 network id for this chain (`eip155:<id>`). */
/** Human-readable network name for wallet_addEthereumChain (the MetaMask "add network" UI). */
export const CHAIN_NAME: string =
  process.env.NEXT_PUBLIC_CHAIN_NAME ?? (CHAIN_ID === baseSepolia.id ? 'Base Sepolia' : `Chain ${CHAIN_ID}`);

export const CAIP2_NETWORK = `eip155:${CHAIN_ID}` as const;

/**
 * Where to look an address up on a block explorer, for THIS chain.
 *
 * Three components each declared their own `const EXPLORER = 'https://sepolia.basescan.org/address/'` —
 * correct on Base Sepolia and wrong everywhere else, so on another chain every "explorer ↗" link sent a
 * person to a scanner that has never heard of the address they clicked. Chain-derived here, overridable
 * per deployment; empty when the chain has no explorer, and callers render no link rather than a broken
 * one.
 */
export const EXPLORER: string =
  process.env.NEXT_PUBLIC_EXPLORER_ADDRESS_BASE
  ?? (CHAIN_ID === baseSepolia.id ? 'https://sepolia.basescan.org/address/' : '');

// The committed deployment for THIS chain, from the reviewed deployment manifests — the single
// source of truth every consumer shares (R7.3). Absent for a machine-local chain (anvil), which is what
// the injected JSON is for.
const COMMITTED: Record<number, DeploymentsDoc> = {
  [baseSepolia.id]: BASE_SEPOLIA as unknown as DeploymentsDoc,
  [frontRange.chainId]: frontRange as unknown as DeploymentsDoc,
  [hn.chainId]: hn as unknown as DeploymentsDoc,
  34348: FAITHCHAIN as unknown as DeploymentsDoc,
};

/** NEXT_PUBLIC_DEPLOYMENT names the record when a chain carries more than one contract generation: the estates on it move
 *  one at a time (estates/<id>.estate.json `deployment`). Unset: the chain's own record. An unknown name is an error. */
const BY_NAME: Record<string, DeploymentsDoc> = { faithchain: FAITHCHAIN as unknown as DeploymentsDoc, 'faithchain-5': FAITHCHAIN_5 as unknown as DeploymentsDoc };
const RECORD_NAME = process.env.NEXT_PUBLIC_DEPLOYMENT?.trim();
const NAMED = RECORD_NAME ? BY_NAME[RECORD_NAME] : undefined;
if (RECORD_NAME && !NAMED) throw new Error(`NEXT_PUBLIC_DEPLOYMENT names no record this build carries: ${RECORD_NAME}`);
if (NAMED && Number(NAMED.chainId) !== CHAIN_ID) throw new Error(`NEXT_PUBLIC_DEPLOYMENT=${RECORD_NAME} is for chain ${NAMED.chainId}, but CHAIN_ID is ${CHAIN_ID}`);

if (INJECTED && INJECTED.chainId != null && Number(INJECTED.chainId) !== CHAIN_ID) {
  throw new Error(`NEXT_PUBLIC_CONTRACTS_JSON is for chain ${INJECTED.chainId}, but CHAIN_ID is ${CHAIN_ID}`);
}

/**
 * Committed FIRST, injected OVER it — and the order is the point.
 *
 * `NEXT_PUBLIC_CONTRACTS_JSON` is set by hand in the deployment's environment, so it is a COPY of the
 * committed file taken at some past moment. A copy cannot grow: every contract added to
 * `deployments-<network>.json` after the paste is simply absent, and an absent address resolves to
 * `0x0`, which reads to the app as "not deployed on this chain". That is how the Ask surface went missing
 * on a chain where its enforcer had been live for hours — the address existed in the repo, on chain, and
 * in the a2a's own vars, and only the Home's pasted copy had never heard of it (2026-09-03).
 *
 * Merging the other way round fixes the whole class: a stale paste can no longer DELETE a contract, while
 * a deliberate per-key override still wins. Both documents are for the same chain — the guard above
 * refuses anything else — so overlaying them is well-defined.
 */
// A named record is the whole answer: a pasted copy (NEXT_PUBLIC_CONTRACTS_JSON) never overrides it.
const DEPLOYED: DeploymentsDoc = NAMED ?? { ...(COMMITTED[CHAIN_ID] ?? {}), ...(INJECTED ?? {}) };
if (!COMMITTED[CHAIN_ID] && !INJECTED) {
  throw new Error(`no contract addresses for chain ${CHAIN_ID}: commit a deployments-<network>.json or set NEXT_PUBLIC_CONTRACTS_JSON`);
}

/** Spec 311 — authority deployment epoch of the contracts this build targets. */
export const DEPLOYMENT_EPOCH: string | undefined = DEPLOYED.deploymentEpoch;

const addr = (k: string): Address => (DEPLOYED[k] ?? '0x0000000000000000000000000000000000000000') as Address;

/** Spec 408/410 — the contract generation this estate runs (1 pre-spec-408, 2 spec 408, 3 spec 410): a deployment fact read from the
 *  deployments JSON, never inferred from a failed read. */
export const CONTRACTS_GENERATION = contractsGenerationOf(DEPLOYED as { contractsGeneration?: unknown });

export const CONTRACTS = {
  entryPoint: addr('entryPoint'),
  /** The estate's UniversalSignatureValidator (aims-w2 H2: the chain-state reader's signature reads). */
  universalSignatureValidator: addr('universalSignatureValidator'),
  agentAccountFactory: addr('agentAccountFactory'),
  agentAccountImplementation: addr('agentAccountImplementation'),
  agentNameRegistry: addr('agentNameRegistry'),
  agentNameUniversalResolver: addr('agentNameUniversalResolver'),
  agentNameResolver: addr('agentNameResolver'),
  agentProfileResolver: addr('agentProfileResolver'),
  custodyPolicy: addr('custodyPolicy'),
  permissionlessSubregistry: addr('permissionlessSubregistry'),
  agentRelationship: addr('agentRelationship'),
  // ERC-7710 delegation (ADR-0019: relying site = scoped delegate of the person SA).
  delegationManager: addr('delegationManager'),
  timestampEnforcer: addr('timestampEnforcer'),
  allowedTargetsEnforcer: addr('allowedTargetsEnforcer'),
  allowedMethodsEnforcer: addr('allowedMethodsEnforcer'),
  valueEnforcer: addr('valueEnforcer'),
  // spec 272/243 — PaymentEnforcer gates an x402 payment delegation (treasury → treasury):
  // per-charge + aggregate caps, transfer-only, single-use nonce, payee-bound.
  paymentEnforcer: addr('paymentEnforcer'),
  // spec 253 — the org-create ceremony batches approveHash(digest) for its outbound
  // grants into the deploy userOp; the SA's isValidSignature 0x03 branch consults this.
  approvedHashRegistry: addr('approvedHashRegistry'),
  // Demo USDC (spec 272/243) — the treasury views read its balanceOf for each treasury SA.
  mockUsdc: addr('mockUsdc'),
  // spec 279 — AgentRegistryBase: the SA-anchored discovery registry the Registry tab reads
  // (registry entries per named agent) + registers named agents into.
  agentRegistryBase: addr('agentRegistryBase'),
  // spec 350 §2 — DigestBindingEnforcer binds a MANDATE to the one ask it was granted for. Present
  // only where the harness is deployed; absent ⇒ the Ask cannot mint authority here (and says so).
  digestBindingEnforcer: addr('digestBindingEnforcer'),
  payloadClassesEnforcer: addr('payloadClassesEnforcer'), // spec 410 §7 (generation 3)
  // The joint-agreement registry a two-party consent is verified by (/consent-sign computes its consent digest).
  attestationRegistry: addr('attestationRegistry'),
} as const satisfies Record<string, Address>;

/** The generation this estate moved from, in place: the bridge its accounts enter and the factory that made them. Null on
 *  an estate that never moved. */
export const PREVIOUS_GENERATION: { bridge: Address; factory: Address } | null = (() => {
  const d = DEPLOYED as unknown as { generation5Bridge?: Address; previousGeneration?: { agentAccountFactory?: Address } };
  return d.generation5Bridge && d.previousGeneration?.agentAccountFactory ? { bridge: d.generation5Bridge, factory: d.previousGeneration.agentAccountFactory } : null;
})();

/** The contracts that move replaced, old address to new. Empty on an estate that never moved. */
export const MOVED_CONTRACTS: MovedAddresses = movedAddresses((DEPLOYED as unknown as { previousGeneration?: Record<string, unknown> }).previousGeneration, DEPLOYED as unknown as Record<string, unknown>);
/** Where a permission from before that move is asked about: the manager that recorded withdrawals, and its time limit. */
export const PREVIOUS_PERMISSIONS: { manager: Address; timestamp?: Address } | null = (() => {
  const p = (DEPLOYED as unknown as { previousGeneration?: { delegationManager?: Address; timestampEnforcer?: Address } }).previousGeneration;
  return p?.delegationManager ? { manager: p.delegationManager, timestamp: p.timestampEnforcer } : null;
})();

/** Spec 445 (audit RUNC-1) — the contracts the organization's OVERSIGHT wire is built from, in the shape
 *  `@ap-home/shared` oversight-targets reads. `siteCaveats` mints from this and `verifyStewardship` recognises
 *  with it, so the two cannot name different targets. */
export const OVERSIGHT_CONTRACTS: OversightContracts = {
  allowedTargetsEnforcer: CONTRACTS.allowedTargetsEnforcer,
  timestampEnforcer: CONTRACTS.timestampEnforcer,
  valueEnforcer: CONTRACTS.valueEnforcer,
  agentRelationship: CONTRACTS.agentRelationship,
  agentNameRegistry: CONTRACTS.agentNameRegistry,
  // The untyped legacy subregistry is ABSENT on a generation-4 chain (`.impact` retired 2026-11-10; the manifest has no
  // `permissionlessSubregistry`), and `addr()` reads an absent key as the zero address — which is truthy, so it would be
  // minted as a third target and expected by the recogniser. Absent means absent.
  permissionlessSubregistry: /^0x0{40}$/i.test(CONTRACTS.permissionlessSubregistry) ? undefined : CONTRACTS.permissionlessSubregistry,
};

/** spec 346 — per-suffix PermissionlessSubregistry map (`me org team svc workspace treasury registry`), present only on
 *  deployments where `AddTypedRoots.s.sol` has run. An absent suffix means "no typed claim on this chain" — never a
 *  fall-back to the legacy subregistry. */
/** ap-town spec 431 — per-suffix PricedSubregistry map, present once `AddPricedSubregistries.s.sol` has run on this
 *  chain. A suffix listed here is PURCHASED (a ticket from this Home's naming gate + the fee from the person's
 *  treasury); one absent is claimed free through `PERMISSIONLESS_SUBREGISTRIES`, or not at all. */
export const PRICED_SUBREGISTRIES: Partial<Record<string, Address>> =
  ((DEPLOYED as unknown as { pricedSubregistries?: Record<string, string> }).pricedSubregistries ?? {}) as Partial<Record<string, Address>>;
/** Where every naming fee goes — the town's naming treasury (spec 431 §4). */
export const NAMING_FEE_TREASURY: Address | null = ((DEPLOYED as unknown as { namingFeeTreasury?: string }).namingFeeTreasury as Address | undefined) ?? null;

export const PERMISSIONLESS_SUBREGISTRIES: Partial<Record<string, Address>> =
  ((DEPLOYED as unknown as { permissionlessSubregistries?: Record<string, string> }).permissionlessSubregistries ?? {}) as Partial<Record<string, Address>>;
