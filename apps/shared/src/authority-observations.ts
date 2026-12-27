// THE AUTHORITY OBSERVATIONS this product reads (spec 450 §4.1–§4.2, §15 Q1-A; aims-w2 brief H1/H2/H3).
//
// One chain-state reader and one observation cache per estate deployment, shared by every check a Worker makes:
// delegation revocation, a delegator's signature, a session acceptance, the account's custody epoch. A check
// returns its ANSWER with the OBSERVATION it rested on (block, hash, provider, custody key) — a bare boolean reads
// as revoked / not verified in Ring 0 now. Freshness is chain-state's policy, never a product memo:
//   - an ACT (anything a mandate spends, a harness step) reads through `cache.act` — fresh, never stored;
//   - a private READ reads through the cache's `'private-read'` class (≤ 12 s epoch, 5 min signature verdict keyed by
//     the custody epoch, so a removed custodian refuses within the epoch bound).
// The provider id is the ESTATE's (`<estate>-rpc`), never a chain-name guess; the deployment is the contract set.

import { createAuthorityObservationCache, createChainAuthorityReader, delegationChecksFromObservations,
  type ActAuthorityReads, type AuthorityObservationCache, type AuthorityObservationV1, type ChainAuthorityReader,
  type ObservationStorePort, type ReadClass } from '@agenticprimitives/chain-state';
import { createViemChainProvider, type ViemPublicClientLike } from '@agenticprimitives/chain-state-viem';
import { nearReads, type NearAuthorityEnv } from './near-authority';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { createEpochlessLedger, epochlessAccountsAllowed, epochlessAwareCache, epochlessAwareClient, type EpochlessEnv,
  type EpochlessLedger } from './epochless-accounts';

/**
 * A FAILED CHAIN READ SAYS WHY, in the Worker's log. The reader turns every failure into the same fail-closed refusal
 * ("revocation check unavailable"), which is right for the caller and useless to an operator: a throttled endpoint
 * (HTTP 429), a timeout and a bad URL were indistinguishable (2026-12-15). The error is rethrown unchanged.
 */
export function saidOnFailure(client: ViemPublicClientLike, source: string, log: (line: string) => void = (l) => console.warn(l)): ViemPublicClientLike {
  const said = <A extends unknown[], R>(what: string, f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    try { return await f(...a); }
    catch (e) {
      const err = e as { status?: unknown; shortMessage?: unknown; message?: unknown; name?: unknown };
      // A contract that reverted ANSWERED (an epoch-less account's custodyEpoch does, by design): not an endpoint failure.
      if (/revert/i.test(String(err.shortMessage ?? err.message ?? ''))) throw e;
      log(`[chain-read] ${source} ${what} failed: ${err.status !== undefined ? `HTTP ${String(err.status)} ` : ''}${String(err.shortMessage ?? err.message ?? e).slice(0, 240)}`);
      throw e;
    }
  };
  return {
    getBlock: said('getBlock', (args?: { blockTag?: 'latest' }) => client.getBlock(args)),
    getCode: said('getCode', (args: { address: Address; blockNumber?: bigint }) => client.getCode(args)),
    readContract: said('readContract', (args: unknown) => client.readContract(args)),
  };
}

/** How many consecutive failed chain reads pause the estate's one provider, and for how long. */
export const CHAIN_BREAKER_THRESHOLD = 6;
export const CHAIN_BREAKER_COOLDOWN_MS = 2_000;

export interface AuthorityEnv extends EpochlessEnv {
  CHAIN_ID?: string;
  RPC_URL?: string;
  DELEGATION_MANAGER?: string;
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
  ESTATE_ID?: string;
}

export interface EstateAuthority {
  reader: ChainAuthorityReader;
  /** The estate's observation cache, with the epoch-less rule applied (`./epochless-accounts`). */
  cache: AuthorityObservationCache;
  deployment: string;
  chainId: number;
  delegationManager: Address;
  /** Whether this deployment serves an account whose implementation has no custody epoch (a development estate that
   *  declares the pre-reset allowance), and what this isolate has proven about such accounts. */
  epochlessAllowed: boolean;
  epochless: EpochlessLedger;
}

const isAddr = (a: unknown): a is Address => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);

/** The contract set the reader reads — the cache scopes every key by it (chain-state review M-1). */
export const deploymentOf = (env: AuthorityEnv): string =>
  `chain:${Number(env.CHAIN_ID)}/dm:${String(env.DELEGATION_MANAGER ?? '').toLowerCase()}`;

/** The estate's provider id (it lands in every observation's `source`; never a URL, never another chain's name). */
export const providerIdOf = (env: AuthorityEnv): string =>
  `${(env.ESTATE_ID ?? '').trim() || `chain-${Number(env.CHAIN_ID)}`}-rpc`;

const memo = new Map<string, EstateAuthority>();

/**
 * The estate's reader + observation cache, or `null` when the deployment does not say which chain / contracts it
 * reads (then every check refuses — there is no second mechanism). `client` / `store` are injection seams (tests,
 * a durable store); production passes neither and gets one per isolate per deployment.
 */
export function estateAuthority(env: AuthorityEnv, opts: { client?: ViemPublicClientLike; store?: ObservationStorePort; now?: () => number } = {}): EstateAuthority | null {
  const chainId = Number(env.CHAIN_ID);
  if (!Number.isInteger(chainId) || chainId <= 0 || !isAddr(env.DELEGATION_MANAGER) || !isAddr(env.UNIVERSAL_SIGNATURE_VALIDATOR)) return null;
  if (!opts.client && !env.RPC_URL) return null;
  const deployment = deploymentOf(env);
  const epochlessAllowed = epochlessAccountsAllowed(env);
  const key = `${deployment}|${providerIdOf(env)}|${env.RPC_URL ?? ''}|epochless:${epochlessAllowed ? 'served' : 'refused'}`;
  const injected = !!(opts.client || opts.store || opts.now);
  const hit = injected ? undefined : memo.get(key);
  if (hit) return hit;
  // The provider reads through THIS client (the same `http(RPC_URL)` public client the provider would build itself), with
  // `custodyEpoch()` classified: a proven epoch-less account is answered or refused by the estate's declaration, and a
  // read that failed is still a failure (defect 1; ./epochless-accounts).
  const epochless = createEpochlessLedger(opts.now);
  const base: ViemPublicClientLike = saidOnFailure(opts.client ?? (createPublicClient({ transport: http(env.RPC_URL) }) as unknown as ViemPublicClientLike), providerIdOf(env));
  const reader = createChainAuthorityReader({
    chainId,
    // ONE PROVIDER, SO THE BREAKER IS THE WHOLE ESTATE'S SWITCH (found live 2026-12-15). With the package defaults
    // (3 failures, 30 s) a burst the chain endpoint throttled (HTTP 429) opened it, and for the next 30 s every
    // verification for every person was refused unread — "auth failed" on a page load, for about a minute. A short
    // pause still backs off a throttling endpoint; refusals stay fail-closed, they just end when the endpoint answers.
    breakerThreshold: CHAIN_BREAKER_THRESHOLD,
    breakerCooldownMs: CHAIN_BREAKER_COOLDOWN_MS,
    providers: [createViemChainProvider({
      source: providerIdOf(env),
      delegationManager: env.DELEGATION_MANAGER as Address,
      universalSignatureValidator: env.UNIVERSAL_SIGNATURE_VALIDATOR as Address,
      client: epochlessAwareClient(base, { allow: epochlessAllowed, ledger: epochless }),
    })],
  });
  const cache = epochlessAwareCache(
    createAuthorityObservationCache({ reader, deployment, ...(opts.store ? { store: opts.store } : {}), ...(opts.now ? { now: opts.now } : {}) }),
    epochless,
  );
  const out: EstateAuthority = { reader, cache, deployment, chainId, delegationManager: env.DELEGATION_MANAGER as Address, epochlessAllowed, epochless };
  if (!injected) memo.set(key, out);
  return out;
}

/** Delegation `MethodAuthorizationChecks` over the ACT reads (fresh; a mandate-spending check never reads a cache). */
export function observedDelegationChecks<D extends { delegator: Address }>(acts: ActAuthorityReads, digestOf: (d: D) => Hex) {
  return delegationChecksFromObservations<D>(acts, digestOf);
}

/** a2a `WireChecks` (`erc1271`, `isRevoked(digest, delegator)`) over the same ACT reads; `onObservation` collects
 *  every read for the caller's audit posture. */
export function observedWireChecks(acts: ActAuthorityReads, onObservation?: (o: AuthorityObservationV1) => void) {
  return {
    erc1271: async (signer: Address, digest: Hex, signature: Hex) => {
      const r = await acts.verifySignature({ signer, digest, signature });
      onObservation?.(r.observation);
      return { answer: r.valid, observation: r.observation };
    },
    isRevoked: async (digest: Hex, delegator: Address) => {
      const r = await acts.isDelegationRevoked(delegator, digest);
      onObservation?.(r.observation);
      return { answer: r.revoked, observation: r.observation };
    },
  };
}

/** A deployment that binds the object beside its chain reads through it (spec 466 L29), and only through it. A caller
 *  that injects its own client, store or clock keeps them. */
const readsNearChain = (env: AuthorityEnv, opts: Parameters<typeof estateAuthority>[1] = {}): env is NearAuthorityEnv =>
  !!(env as NearAuthorityEnv).AUTHORITY_READS && !opts.client && !opts.store && !opts.now;

const ZERO_HASH = `0x${'0'.repeat(64)}` as Hex;

/**
 * The reads a deployment that cannot say which chain it reads gets: every answer UNFAVOURABLE, every observation
 * `fail-closed:<reason>` (block 0) — so Ring 0 refuses it as unconfirmed whatever the answer field says. Never a
 * second mechanism: there is no other place a favourable answer can come from.
 */
export function failClosedActReads(reason: string, chainId = 0, now: () => number = Date.now): ActAuthorityReads {
  const obs = (subject: Address, kind: AuthorityObservationV1['kind'], digest: Hex): AuthorityObservationV1 => ({
    chainId, blockNumber: 0n, blockHash: ZERO_HASH, observedAt: now(), source: `fail-closed:${reason}`,
    subject, kind, digest, codeClass: null, custodyEpoch: null, epochObservedAt: now(), notAfter: now(), derivation: 'chain',
  });
  return {
    readCustodyEpoch: async (subject) => ({ codeClass: null, custodyEpoch: null, observation: obs(subject, 'custody-epoch', ZERO_HASH) }),
    verifySignature: async (input) => ({ valid: false, deployed: false, observation: obs(input.signer, 'signature', input.digest) }),
    isDelegationRevoked: async (delegator, hash) => ({ revoked: true, observation: obs(delegator, 'revocation', hash) }),
    isSessionDelegationAccepted: async (principal, hash) => ({ accepted: false, observation: obs(principal, 'session-acceptance', hash) }),
  };
}

/** The estate's ACT reads, or fail-closed reads naming why there are none. */
export function actReadsOf(env: AuthorityEnv, opts: Parameters<typeof estateAuthority>[1] = {}): ActAuthorityReads {
  if (readsNearChain(env, opts)) return nearReads(env, 'act');
  const a = estateAuthority(env, opts);
  return a ? a.cache.act : failClosedActReads('authority-not-configured', Number(env.CHAIN_ID) || 0);
}

/**
 * The cache's reads for one READ class, in the `ActAuthorityReads` shape the observed checks take. A private read
 * (an inbox, a relationship list, a vault record under a standing wire) is not an act: chain-state's policy bounds
 * how old its answer may be (revocation and custody epoch 12 s; a signature verdict 5 min, keyed by the custody
 * epoch so a rotation or a removed custodian invalidates it). This replaces every product-side "proven valid, keep
 * it N seconds" memo — the bound is the policy's, and the observation says which block answered.
 */
export function readClassReads(cache: AuthorityObservationCache, cls: ReadClass): ActAuthorityReads {
  return {
    readCustodyEpoch: (subject) => cache.readCustodyEpoch(subject, cls),
    verifySignature: (input) => cache.verifySignature(input, cls),
    isDelegationRevoked: (delegator, hash) => cache.isDelegationRevoked(delegator, hash, cls),
    isSessionDelegationAccepted: (principal, hash) => cache.isSessionDelegationAccepted(principal, hash, cls),
  };
}

/** The estate's reads for a READ class, or fail-closed reads naming why there are none. */
export function privateReadsOf(env: AuthorityEnv, opts: Parameters<typeof estateAuthority>[1] = {}): ActAuthorityReads {
  if (readsNearChain(env, opts)) return nearReads(env, 'private-read');
  const a = estateAuthority(env, opts);
  return a ? readClassReads(a.cache, 'private-read') : failClosedActReads('authority-not-configured', Number(env.CHAIN_ID) || 0);
}

export { epochlessAccountsAllowed, EPOCHLESS_REFUSAL_SOURCE, classifyCustodyEpochFailure } from './epochless-accounts';

/** Re-exported so a product surface asks the one rule ("a real block, a real hash, a confirming provider"). */
export { isConfirmedEvidence } from '@agenticprimitives/chain-state';
