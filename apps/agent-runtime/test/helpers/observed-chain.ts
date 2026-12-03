// Test support for spec 450's observed checks (aims-w2 H2). A check's answer must now come with a CONFIRMED observation
// of that very read (a real block, a real hash, the right subject and digest), or Ring 0 refuses it — so a test cannot
// hand a verifier a boolean any more. This builds the REAL production path — chain-state's reader and observation
// cache (`estateAuthority`, the same factory the Workers use), chain-state-viem's provider, and `observedDelegationChecks`
// / `observedWireChecks` — over a stand-in CHAIN CLIENT whose three reads (getBlock, getCode, readContract) answer what
// the test says the chain says. Nothing above the client is a stand-in.
import type { Address, Hex } from 'viem';
import { estateAuthority, observedDelegationChecks, observedWireChecks } from '@ap-home/shared/authority-observations';
import type { ActAuthorityReads } from '@agenticprimitives/chain-state';

export const TEST_CHAIN_ID = 84532;
export const TEST_DM = '0x00000000000000000000000000000000000000d1' as Address;
export const TEST_USV = '0x00000000000000000000000000000000000000d2' as Address;
const CONTRACT_CODE = '0x6080604052' as Hex;

export interface ChainAnswers {
  /** USV `isValidSig(signer, digest, signature)` — the chain's answer (may throw: an unreadable chain). */
  isValidSig?: (signer: Address, digest: Hex, signature: Hex) => boolean | Promise<boolean>;
  /** DelegationManager `isRevoked(hash)`. Default: not revoked. */
  isRevoked?: (hash: Hex) => boolean | Promise<boolean>;
  /** An account's code. Default: a contract account. */
  codeOf?: (address: Address) => Hex | undefined;
  /** `custodyEpoch()` of a contract account. Default 1. */
  custodyEpochOf?: (address: Address) => bigint;
  /** The block the chain is at. Default 1000. */
  block?: () => bigint;
}

export function stubChainClient(a: ChainAnswers) {
  return {
    async getBlock() {
      const n = a.block?.() ?? 1000n;
      return { number: n, hash: (`0x${n.toString(16).padStart(64, 'a')}`) as Hex };
    },
    async getCode({ address }: { address: Address }) { return a.codeOf ? a.codeOf(address) : CONTRACT_CODE; },
    async readContract(args: unknown) {
      const { functionName, args: xs, address } = args as { functionName: string; args: readonly unknown[]; address: Address };
      if (functionName === 'isValidSig') return a.isValidSig ? !!(await a.isValidSig(xs[0] as Address, xs[1] as Hex, xs[2] as Hex)) : false;
      if (functionName === 'isRevoked') return a.isRevoked ? !!(await a.isRevoked(xs[0] as Hex)) : false;
      if (functionName === 'custodyEpoch') return a.custodyEpochOf ? a.custodyEpochOf(address) : 1n;
      if (functionName === 'hasAcceptedSessionDelegation') return true;
      throw new Error(`stub chain: no answer for ${functionName}`);
    },
  };
}

export const testAuthorityEnv = { CHAIN_ID: String(TEST_CHAIN_ID), DELEGATION_MANAGER: TEST_DM, UNIVERSAL_SIGNATURE_VALIDATOR: TEST_USV, ESTATE_ID: 'test' };

/** The estate's act reads (the REAL observation cache) over a chain that answers `a`. */
export function observedActReads(a: ChainAnswers, env: Partial<typeof testAuthorityEnv> = {}): ActAuthorityReads {
  const authority = estateAuthority({ ...testAuthorityEnv, ...env }, { client: stubChainClient(a) });
  if (!authority) throw new Error('observedActReads: the test env names no chain');
  return authority.cache.act;
}

/** The whole estate authority (cache + reader), for code that takes the cache's read classes. */
export function observedAuthority(a: ChainAnswers, env: Partial<typeof testAuthorityEnv> = {}) {
  const authority = estateAuthority({ ...testAuthorityEnv, ...env }, { client: stubChainClient(a) });
  if (!authority) throw new Error('observedAuthority: the test env names no chain');
  return authority;
}

/**
 * Delegation `MethodAuthorizationChecks` from the boolean answers a test used to hand-build: `isRevoked(d)` and
 * `verifySignature({signer, digest, signature})` are what the CHAIN answers; the observed checks are real.
 */
export function observedChecksFrom<D extends { delegator: Address }>(o: {
  delegationDigest: (d: D) => Hex;
  isRevoked?: (d: D) => boolean | Promise<boolean>;
  verifySignature?: (a: { signer: Address; digest: Hex; signature: Hex }) => boolean | Promise<boolean>;
}, env: Partial<typeof testAuthorityEnv> = {}) {
  // The chain's isRevoked is keyed by HASH; the test's answer by delegation. Each delegation the checks are asked about
  // is remembered by its digest so the chain can answer for it.
  const byHash = new Map<string, D>();
  const reads = observedActReads({
    isRevoked: async (h) => { const d = byHash.get(h.toLowerCase()); return d && o.isRevoked ? o.isRevoked(d) : false; },
    isValidSig: async (signer, digest, signature) => (o.verifySignature ? o.verifySignature({ signer, digest, signature }) : false),
  }, env);
  const checks = observedDelegationChecks<D>(reads, o.delegationDigest);
  return {
    delegationDigest: o.delegationDigest,
    isRevoked: (d: D) => { byHash.set(o.delegationDigest(d).toLowerCase(), d); return checks.isRevoked(d); },
    verifySignature: checks.verifySignature,
  };
}

/** a2a `WireChecks` (`erc1271`, `isRevoked(digest, delegator)`) over a chain that answers `a`. */
export function observedWireChecksFrom(a: ChainAnswers, env: Partial<typeof testAuthorityEnv> = {}) {
  return observedWireChecks(observedActReads(a, env));
}

/**
 * The REAL act reads over a test's existing `readContract` stub (the one it already hands `HarnessDeps`): the stub
 * answers `isValidSig` / `isRevoked` as before; block and code are the stand-in chain's. The env's DM / USV are the
 * addresses the provider asks, so a stub that checks the address keeps working.
 */
export function observedFromReadContract(
  readContract: (a: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }) => Promise<unknown>,
  env: { CHAIN_ID?: string; DELEGATION_MANAGER?: string; UNIVERSAL_SIGNATURE_VALIDATOR?: string } = {},
  codeOf?: (address: Address) => Hex | undefined,
): ActAuthorityReads {
  const e = { ...testAuthorityEnv, ...Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === 'string' && v)) };
  const client = stubChainClient({ ...(codeOf ? { codeOf } : {}) });
  const authority = estateAuthority(e, {
    client: { ...client, readContract: (a: unknown) => (/^(isValidSig|isRevoked)$/.test((a as { functionName: string }).functionName) ? readContract(a as never) : client.readContract(a)) },
  });
  if (!authority) throw new Error('observedFromReadContract: the env names no chain');
  return authority.cache.act;
}

/**
 * aims-w2 H12 — the REAL principal-facts port (`principalFactsFor` → harness `chainPrincipalFacts`) over a stand-in chain
 * that answers, per account: its `atl:agentType`, its code, its charter edges (subject → owner, in a status), its primary
 * name and its custody. Default: a Person — a contract account, chartered under nobody, a `.me` name, one passkey.
 */
export interface AccountFacts { type?: string | null; code?: Hex; charteredUnder?: Array<{ owner: string; status?: number }>; name?: string | null; mode?: number; custodians?: number; passkeys?: number }
export async function principalFactsOver(facts: Record<string, AccountFacts>) {
  const { principalFactsFor } = await import('../../src/principal-facts.js');
  const { RELATIONSHIP_TYPE } = await import('@agenticprimitives/agent-relationships');
  const REL = '0x00000000000000000000000000000000000000e7' as Address;
  const of = (a: string): AccountFacts => facts[a.toLowerCase()] ?? {};
  const edgeId = (subject: string, i: number) => (`0x${subject.slice(2).padStart(62, '0')}${i.toString(16).padStart(2, '0')}`) as Hex;
  return principalFactsFor({
    relationships: REL,
    getCode: async ({ address }) => of(address).code ?? CONTRACT_CODE,
    derivedTypeOf: async (a) => (of(a).type === undefined ? 'person' : of(a).type!),
    primaryNameOf: async (a) => (of(a).name === undefined ? 'someone.me' : of(a).name!),
    readContract: async ({ functionName, args, address }) => {
      if (functionName === 'getEdgesBySubject') return (of(String(args![0])).charteredUnder ?? []).map((_, i) => edgeId(String(args![0]), i));
      if (functionName === 'getEdge') {
        const id = String(args![0]);
        const subject = Object.keys(facts).find((s) => (of(s).charteredUnder ?? []).some((_, i) => edgeId(s, i) === id))!;
        const e = of(subject).charteredUnder![parseInt(id.slice(-2), 16)]!;
        return { object_: e.owner, relationshipType: RELATIONSHIP_TYPE.CHARTERED_UNDER, status: e.status ?? 2 };
      }
      if (functionName === 'custodianCount') return BigInt(of(address).custodians ?? 1);
      if (functionName === 'passkeyCount') return BigInt(of(address).passkeys ?? 1);
      throw new Error(`stub chain: no answer for ${functionName}`);
    },
  })!;
}
