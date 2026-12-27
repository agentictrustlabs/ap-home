// THE CHAIN A LIVE GATE SIGNS FOR — read from the estate it runs against, never built into the gate.
//
// 36 gates were written with Faithnet's chain id (34348) and its generation's contract addresses in their text. Run
// against any other estate (fr-estate-5 on fr-town-1, 2026-12-21) they sign mandates naming enforcers that chain does
// not have, and the runtime rightly answers "caveat denied: unknown enforcer". A gate that moves here reads:
//   • the chain id the runtime declares on its public /health;
//   • the contract addresses from the estate's deployment record — the pinned one in @agenticprimitives/contracts, or,
//     for a town that publishes its own descriptor (TOWN_DESCRIPTOR_URL), the record its signature covers, checked
//     the way the one-click build checks it (estate-oneclick/town.mts).
// It throws when it cannot read either: a gate never falls back to another chain's addresses.
import { resolve } from 'node:path';
import { deploymentRecord } from '../estate-shape.mts';
import { estateForRuntime } from './estate-hosts.mts';

export interface GateChain {
  chainId: number;
  /** The deployment record's addresses (agentAccountFactory, delegationManager, timestampEnforcer, mockUsdc, …). */
  record: Record<string, unknown>;
  /** The enforcer map the delegation helpers take (`@agenticprimitives/delegation` EnforcerAddressMap keys). */
  enforcers: { delegationManager: `0x${string}`; timestamp: `0x${string}`; allowedTargets: `0x${string}`; allowedMethods: `0x${string}`; value: `0x${string}`; payment?: `0x${string}`; digestBinding?: `0x${string}`; payloadClasses?: `0x${string}`; quorum?: `0x${string}` };
}

const ROOT = resolve(new URL('../..', import.meta.url).pathname);

export async function gateChain(runtime: string): Promise<GateChain> {
  if (process.env.TOWN_DESCRIPTOR_URL) await (await import('../estate-oneclick/town.mts')).resolveTown();
  const { d } = estateForRuntime(ROOT, runtime);
  const { file, record } = deploymentRecord(d);
  if (!record) throw new Error(`no deployment record for ${d.id} at ${file} (a town that publishes its own: set TOWN_DESCRIPTOR_URL)`);
  const h = (await (await fetch(`${runtime.replace(/\/+$/, '')}/health`)).json()) as { chainId?: number };
  const chainId = Number(h.chainId);
  if (!Number.isInteger(chainId)) throw new Error(`${runtime}/health declares no chainId`);
  if (Number(record.chainId) !== chainId) throw new Error(`${d.id}'s deployment record is chain ${String(record.chainId)}, its runtime says ${chainId}`);
  const a = (k: string): `0x${string}` => {
    const v = record[k];
    if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${d.id}'s deployment record has no ${k}`);
    return v as `0x${string}`;
  };
  const opt = (k: string): `0x${string}` | undefined => (typeof record[k] === 'string' && /^0x[0-9a-fA-F]{40}$/.test(record[k] as string) ? record[k] as `0x${string}` : undefined);
  return {
    chainId, record,
    enforcers: {
      delegationManager: a('delegationManager'), timestamp: a('timestampEnforcer'), allowedTargets: a('allowedTargetsEnforcer'),
      allowedMethods: a('allowedMethodsEnforcer'), value: a('valueEnforcer'),
      ...(opt('paymentEnforcer') ? { payment: opt('paymentEnforcer') } : {}),
      ...(opt('digestBindingEnforcer') ? { digestBinding: opt('digestBindingEnforcer') } : {}),
      ...(opt('payloadClassesEnforcer') ? { payloadClasses: opt('payloadClassesEnforcer') } : {}),
      ...(opt('quorumEnforcer') ? { quorum: opt('quorumEnforcer') } : {}),
    },
  };
}
