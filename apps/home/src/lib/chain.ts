// A delegation signs over both the chain ID and that chain's DelegationManager.
// NEXT_PUBLIC_* values are inlined at build time. Never infer the target from an RPC response.
import { contractsGenerationOf } from '@agenticprimitives/agent-account';
import { defineChain, sha256, stringToHex, type Chain } from 'viem';
import type { Address } from '@agenticprimitives/types';
import type { OversightContracts } from '@ap-home/shared';
import { CONTRACTS as FAITHCHAIN } from '@agenticprimitives/contracts/deployments/faithchain';
import { CONTRACTS as HOPECHAIN } from '@agenticprimitives/contracts/deployments/hopechain';

type DeploymentsDoc = Record<string, unknown>;
const isDocument = (value: unknown): value is DeploymentsDoc =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseInjected(raw: string | undefined): DeploymentsDoc | undefined {
  if (!raw) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error('NEXT_PUBLIC_CONTRACTS_JSON is not valid JSON');
  }
  if (!isDocument(doc)) throw new Error('NEXT_PUBLIC_CONTRACTS_JSON must be an object');
  if (typeof doc.chainId !== 'number' || !Number.isSafeInteger(doc.chainId) || doc.chainId <= 0) {
    throw new Error('NEXT_PUBLIC_CONTRACTS_JSON must declare a positive numeric chainId');
  }
  return doc;
}

const injected = parseInjected(process.env.NEXT_PUBLIC_CONTRACTS_JSON);
const declared = process.env.NEXT_PUBLIC_CHAIN_ID?.trim() || String(injected?.chainId ?? '');
if (!declared) throw new Error('NEXT_PUBLIC_CHAIN_ID is unset and NEXT_PUBLIC_CONTRACTS_JSON carries no chainId');
export const CHAIN_ID = Number(declared);
if (!/^[1-9][0-9]*$/.test(declared) || !Number.isSafeInteger(CHAIN_ID)) {
  throw new Error('NEXT_PUBLIC_CHAIN_ID must be a positive integer');
}
if (CHAIN_ID === 84532) throw new Error('Retired deployment chainId 84532');
if (injected && injected.chainId !== CHAIN_ID) throw new Error('NEXT_PUBLIC_CONTRACTS_JSON chainId differs from NEXT_PUBLIC_CHAIN_ID');

export const DEFAULT_RPC_URL = process.env.NEXT_PUBLIC_RPC_URL || 'http://127.0.0.1:8545';
export const CHAIN_NAME = process.env.NEXT_PUBLIC_CHAIN_NAME ?? `Chain ${CHAIN_ID}`;
export const CHAIN: Chain = defineChain({
  id: CHAIN_ID,
  name: CHAIN_NAME,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [DEFAULT_RPC_URL] } },
});
export const CAIP2_NETWORK = `eip155:${CHAIN_ID}` as const;
export const EXPLORER = process.env.NEXT_PUBLIC_EXPLORER_ADDRESS_BASE ?? '';

// These development records come from Home's exact package pin. Only merge an override
// with the same generation: a new deployment must never inherit the previous addresses.
const pinned = CHAIN_ID === 34348 ? FAITHCHAIN : CHAIN_ID === 34349 ? HOPECHAIN : undefined;
if (pinned && (pinned.chainId !== CHAIN_ID || pinned.contractsGeneration !== 4)) {
  throw new Error('Unexpected development deployment in the pinned contracts package');
}
if (!injected && !pinned) throw new Error('Set NEXT_PUBLIC_CONTRACTS_JSON for this chain');
const generation = injected ? injected.contractsGeneration : pinned?.contractsGeneration;
if (generation !== 5 && !(generation === 4 && (pinned || CHAIN_ID === 31337))) {
  throw new Error('Declare numeric contractsGeneration 5, or 4 on an existing development chain');
}
export const CONTRACTS_GENERATION = contractsGenerationOf({ contractsGeneration: generation });
const defaults = pinned?.contractsGeneration === generation ? pinned : undefined;
const DEPLOYED: DeploymentsDoc = { ...defaults, ...injected };

const ZERO: Address = '0x0000000000000000000000000000000000000000';
function address(value: unknown, field: string): Address {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value) || value === ZERO) {
    throw new Error(`Invalid deployment address for ${field}`);
  }
  return value as Address;
}

// Standalone deployments need at least the same set as scripts/lib/local-anvil.ts.
// An absent optional feature retains the existing zero sentinel.
function addr(key: string, required = false): Address {
  const value = DEPLOYED[key];
  if (value === undefined && !required) return ZERO;
  return address(value, key);
}

export const CONTRACTS = {
  entryPoint: addr('entryPoint', true),
  /** The estate's UniversalSignatureValidator (aims-w2 H2: the chain-state reader's signature reads). */
  universalSignatureValidator: addr('universalSignatureValidator', true),
  agentAccountFactory: addr('agentAccountFactory', true),
  agentAccountImplementation: addr('agentAccountImplementation', true),
  agentNameRegistry: addr('agentNameRegistry'),
  agentNameUniversalResolver: addr('agentNameUniversalResolver'),
  agentNameResolver: addr('agentNameResolver'),
  agentProfileResolver: addr('agentProfileResolver'),
  custodyPolicy: addr('custodyPolicy'),
  permissionlessSubregistry: addr('permissionlessSubregistry'),
  agentRelationship: addr('agentRelationship'),
  // ERC-7710 delegation (ADR-0019: relying site = scoped delegate of the person SA).
  delegationManager: addr('delegationManager', true),
  timestampEnforcer: addr('timestampEnforcer', true),
  allowedTargetsEnforcer: addr('allowedTargetsEnforcer', true),
  allowedMethodsEnforcer: addr('allowedMethodsEnforcer', true),
  valueEnforcer: addr('valueEnforcer', true),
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

// Spec 311, matching scripts/lib/local-anvil.ts. Never inherit another authority set's epoch.
const authority = [CONTRACTS.agentAccountFactory, CONTRACTS.agentAccountImplementation,
  CONTRACTS.delegationManager, CONTRACTS.universalSignatureValidator];
const epochInput = [CHAIN_ID, ...authority.map((value) => value.toLowerCase())].join('|');
export const DEPLOYMENT_EPOCH = 'ep_' + sha256(stringToHex(epochInput)).slice(2, 18);
if (injected?.deploymentEpoch !== undefined && injected.deploymentEpoch !== DEPLOYMENT_EPOCH) {
  throw new Error('Declared deploymentEpoch differs from the authority addresses');
}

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

function registries(key: string): Partial<Record<string, Address>> {
  const entries = DEPLOYED[key];
  if (entries === undefined) return {};
  if (!isDocument(entries)) throw new Error(`Invalid deployment map for ${key}`);
  return Object.fromEntries(Object.entries(entries).map(([suffix, value]) =>
    [suffix, address(value, `${key}.${suffix}`)]));
}

/** Specs 346 and 431. Only typed roots present in the deployment are available. */
export const PRICED_SUBREGISTRIES = registries('pricedSubregistries');
export const PERMISSIONLESS_SUBREGISTRIES = registries('permissionlessSubregistries');
export const NAMING_FEE_TREASURY: Address | null = DEPLOYED.namingFeeTreasury === undefined
  ? null : address(DEPLOYED.namingFeeTreasury, 'namingFeeTreasury');
