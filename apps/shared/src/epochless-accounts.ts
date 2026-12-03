// ACCOUNTS WHOSE IMPLEMENTATION HAS NO CUSTODY EPOCH (w2 deploy, defect 1; spec 450 §4.2 R2).
//
// Every authority read keys its verdict by the account's `custodyEpoch()`. Accounts chartered before the generation-4
// reset proxy to the generation-1 AgentAccount implementation (faithchain `0x8691bFE5…aE9a7`), which has no such function:
// the call reverts with empty data. chain-state-viem's provider lets that revert throw, the reader counts it as a provider
// failure and answers `fail-closed:no-provider` — "the chain could not be read" — and the vault refused the writings and
// sermon publishers' delegations with "signature check unavailable".
//
// THE RULE. "This account's implementation has no custody epoch" is a POSITIVE fact, provable from one successful round
// trip, and it is never the same as "the chain could not be read":
//   - NO EPOCH, proven: the account has code at the pinned block (the provider's own getCode read, recorded here) AND the
//     node answered `custodyEpoch()` deterministically: an execution revert with EMPTY revert data, or an empty return.
//   - UNAVAILABLE, everything else: a transport error, a timeout, a rate limit, any other JSON-RPC error, a revert that
//     carries data, a malformed answer. It still throws, and the reader still refuses (ADR-0013: one mechanism).
// Whether a proven epoch-less account is SERVED is the estate's declaration — the same one that serves pre-reset
// vault-key bindings (`LEGACY_VAULT_KEY_BINDINGS = "allow-until-rebind"`), and only on a runtime/vault/Home whose own
// `ESTATE_STAGE` is exactly `development` (`check:estate-shape` already fails a production estate that declares it):
//   - allowed: the read answers custody epoch 0 — an epoch that never moves, so nothing can ever be "behind" it — and the
//     account is noted. Because no epoch exists to invalidate a held verdict, every signature / revocation / acceptance
//     about a noted account is read FRESH (the `act` class: age 0, never stored), whatever class the caller asked for.
//   - refused: the read throws `AccountWithoutCustodyEpochError` (the reader fails closed by its own mechanism) and the
//     refusal names itself — `fail-closed:account-without-custody-epoch`, plus one loud log per account per isolate that
//     tells the owner to move the account to the current implementation.
//
// Ring 0 follow-up (written up in the fix report): the classification belongs in chain-state-viem's
// `createViemChainProvider().readCustodyEpoch` (and the reader should count a deterministic revert as an answer, never a
// provider failure that feeds the circuit breaker). This module is the narrowest product-side handling: it wraps the
// viem client the provider is given and the cache the estate builds over it, and forks neither.
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, ExecutionRevertedError, HttpRequestError,
  TimeoutError, type Address, type Hex } from 'viem';
import { DEFAULT_FRESHNESS_POLICY, type AuthorityObservationCache, type AuthorityObservationV1, type FreshnessPolicyV1,
  type ReadClass } from '@agenticprimitives/chain-state';
import type { ViemPublicClientLike } from '@agenticprimitives/chain-state-viem';
import { classifyAccountCode } from '@agenticprimitives/types';

/** The declared word (the vault's `LEGACY_VAULT_KEY_ALLOW`): the one estate declaration that serves pre-reset accounts. */
export const PRE_RESET_ALLOWANCE = 'allow-until-rebind';
export const EPOCHLESS_REFUSAL_SOURCE = 'fail-closed:account-without-custody-epoch';

export interface EpochlessEnv {
  /** What the estate is FOR, derived from its declaration. Only exactly `development` can serve a pre-reset account. */
  ESTATE_STAGE?: string;
  /** `allow-until-rebind` — the estate's declared allowance for pre-reset accounts (vault-key bindings and this). */
  LEGACY_VAULT_KEY_BINDINGS?: string;
}

/** May this deployment serve an account whose implementation has no custody epoch? Both facts, exactly. */
export function epochlessAccountsAllowed(env: EpochlessEnv): boolean {
  return env.ESTATE_STAGE === 'development' && (env.LEGACY_VAULT_KEY_BINDINGS ?? '').trim() === PRE_RESET_ALLOWANCE;
}

/** The refusal on an estate that does not allow pre-reset accounts — thrown from the read, so the reader fails closed. */
export class AccountWithoutCustodyEpochError extends Error {
  constructor(readonly account: Address, readonly blockNumber: bigint | undefined) {
    super(refusalWords(account));
    this.name = 'AccountWithoutCustodyEpochError';
  }
}
export const refusalWords = (account: string): string =>
  `account ${account.toLowerCase()} runs an AgentAccount implementation with no custodyEpoch() (chartered before the generation-4 reset), ` +
  'and this estate does not serve pre-reset accounts (only a development estate that declares LEGACY_VAULT_KEY_BINDINGS = ' +
  `"${PRE_RESET_ALLOWANCE}" does). The owner must move the account to the current implementation; until then every authority read about it is refused.`;

/**
 * What a failed `custodyEpoch()` read means. `no-epoch` ONLY for the node's deterministic answer after a successful round
 * trip: an execution revert with empty revert data, or an empty return. Anything else — a transport error, a timeout, a
 * rate limit or other JSON-RPC error, a revert carrying data (a function that exists and refused), a malformed answer —
 * is `unavailable`.
 */
export function classifyCustodyEpochFailure(e: unknown): 'no-epoch' | 'unavailable' {
  if (!(e instanceof BaseError)) return 'unavailable';
  if (e.walk((x) => x instanceof HttpRequestError || x instanceof TimeoutError)) return 'unavailable';
  if (e.walk((x) => x instanceof ContractFunctionZeroDataError)) return 'no-epoch';
  const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (!reverted || !e.walk((x) => x instanceof ExecutionRevertedError)) return 'unavailable';
  // viem's ExecutionRevertedError also matches a node's "gas required exceeds allowance" (JSON-RPC -32000 / -32603): that is
  // the node failing to run the call, not the contract answering. Never a proof of "no epoch" (review follow-up 2).
  if (e.walk((x) => /gas required exceeds allowance/i.test(`${(x as { details?: string }).details ?? ""} ${(x as Error).message}`))) return 'unavailable';
  const raw = (reverted as { raw?: Hex }).raw;
  const empty = reverted.data === undefined && reverted.signature === undefined && (raw === undefined || raw === '0x');
  return empty ? 'no-epoch' : 'unavailable';
}

/** What this isolate has PROVEN about accounts with no custody epoch. Memory only; serving-plane (a wipe re-proves it). */
export interface EpochlessLedger {
  /** Served as epoch 0 (allowed) — every verdict about it is read fresh. */
  isServedEpochless(account: string): boolean;
  /** Refused (not allowed) — a fail-closed answer about it names why. */
  isRefusedEpochless(account: string): boolean;
  noteServed(account: string, blockNumber: bigint | undefined): void;
  noteRefused(account: string, blockNumber: bigint | undefined): void;
  /** A real epoch was read for it (it was moved): it is no longer epoch-less. */
  clear(account: string): void;
}

/** Entries are kept at least this long after their proof — longer than any stored epoch observation may be served
 *  (the longest `custodyEpochMs` row is 60 s), so a stored "epoch 0" is never served without its note beside it. */
const LEDGER_KEEP_MS = 5 * 60_000;
const LEDGER_SOFT_MAX = 10_000;

export function createEpochlessLedger(now: () => number = Date.now): EpochlessLedger {
  const m = new Map<string, { state: 'served' | 'refused'; at: number }>();
  const set = (a: string, state: 'served' | 'refused') => {
    const k = a.toLowerCase();
    m.delete(k);
    m.set(k, { state, at: now() });
    if (m.size > LEDGER_SOFT_MAX) {
      // Evict only notes older than any store life — never one a stored observation could still lean on.
      for (const [key, v] of m) { if (m.size <= LEDGER_SOFT_MAX) break; if (now() - v.at > LEDGER_KEEP_MS) m.delete(key); else break; }
    }
  };
  return {
    isServedEpochless: (a) => m.get(a.toLowerCase())?.state === 'served',
    isRefusedEpochless: (a) => m.get(a.toLowerCase())?.state === 'refused',
    noteServed: (a) => set(a, 'served'),
    noteRefused: (a) => set(a, 'refused'),
    clear: (a) => { m.delete(a.toLowerCase()); },
  };
}

const loggedRefusals = new Set<string>();

/**
 * The viem client the estate's provider reads through, with `custodyEpoch()` classified. Every other read passes through
 * untouched. The provider reads `getCode` then `custodyEpoch()` at ONE pinned block; this records the code class of that
 * `getCode` and calls an account epoch-less only when its code was a contract at the same block.
 */
export function epochlessAwareClient(
  client: ViemPublicClientLike,
  opts: { allow: boolean; ledger: EpochlessLedger; log?: (line: string) => void },
): ViemPublicClientLike {
  const codeAt = new Map<string, ReturnType<typeof classifyAccountCode>>();
  const keyOf = (a: string, b: bigint | undefined) => `${a.toLowerCase()}@${b === undefined ? 'latest' : b.toString()}`;
  const log = opts.log ?? ((l: string) => console.error(l));
  return {
    getBlock: (args) => client.getBlock(args),
    async getCode(args) {
      const code = await client.getCode(args);
      const k = keyOf(args.address, args.blockNumber);
      codeAt.delete(k);
      codeAt.set(k, classifyAccountCode(code));
      if (codeAt.size > 512) codeAt.delete(codeAt.keys().next().value as string);
      return code;
    },
    async readContract(args: unknown) {
      const a = args as { address?: Address; functionName?: string; blockNumber?: bigint };
      if (a.functionName !== 'custodyEpoch' || !a.address) return client.readContract(args);
      try {
        const epoch = await client.readContract(args);
        opts.ledger.clear(a.address);
        return epoch;
      } catch (e) {
        if (classifyCustodyEpochFailure(e) !== 'no-epoch' || codeAt.get(keyOf(a.address, a.blockNumber)) !== 'contract') throw e;
        if (opts.allow) {
          opts.ledger.noteServed(a.address, a.blockNumber);
          return 0n;
        }
        opts.ledger.noteRefused(a.address, a.blockNumber);
        const k = a.address.toLowerCase();
        if (!loggedRefusals.has(k)) { loggedRefusals.add(k); log(`[authority] REFUSED ${refusalWords(a.address)}`); }
        throw new AccountWithoutCustodyEpochError(a.address, a.blockNumber);
      }
    },
  };
}

/**
 * The estate's observation cache with the epoch-less rule applied. For a class that can hold a verdict (private-read,
 * public-read), the subject's custody epoch is read first — the read the class makes anyway, served from the store within
 * its own bound — and a subject proven epoch-less is then answered by the `act` reads: fresh, never stored, never served
 * from a store. A class that holds nothing (act, regulated-read) is unchanged. A fail-closed answer about a refused
 * epoch-less account names why.
 */
export function epochlessAwareCache(
  cache: AuthorityObservationCache,
  ledger: EpochlessLedger,
  policy: FreshnessPolicyV1 = DEFAULT_FRESHNESS_POLICY,
): AuthorityObservationCache {
  const holds = (cls: ReadClass) => {
    const row = policy.rows[cls];
    return !!row && (row.signatureVerdictMs > 0 || row.revocationMs > 0 || row.custodyEpochMs > 0);
  };
  const explain = <T extends { observation: AuthorityObservationV1 }>(r: T): T =>
    r.observation.source.startsWith('fail-closed') && ledger.isRefusedEpochless(r.observation.subject)
      ? { ...r, observation: { ...r.observation, source: EPOCHLESS_REFUSAL_SOURCE } }
      : r;
  const route = async <T extends { observation: AuthorityObservationV1 }>(subject: Address, cls: ReadClass, viaClass: () => Promise<T>, fresh: () => Promise<T>): Promise<T> => {
    if (!holds(cls)) return explain(await viaClass());
    await cache.readCustodyEpoch(subject, cls);
    return explain(await (ledger.isServedEpochless(subject) ? fresh() : viaClass()));
  };
  const act = Object.freeze({
    readCustodyEpoch: async (s: Address) => explain(await cache.act.readCustodyEpoch(s)),
    verifySignature: async (i: Parameters<AuthorityObservationCache['act']['verifySignature']>[0]) => explain(await cache.act.verifySignature(i)),
    isDelegationRevoked: async (d: Address, h: Hex) => explain(await cache.act.isDelegationRevoked(d, h)),
    isSessionDelegationAccepted: async (p: Address, h: Hex) => explain(await cache.act.isSessionDelegationAccepted(p, h)),
  });
  return {
    readCustodyEpoch: async (s, cls) => explain(await cache.readCustodyEpoch(s, cls)),
    verifySignature: (input, cls) => route(input.signer, cls, () => cache.verifySignature(input, cls), () => cache.act.verifySignature(input)),
    isDelegationRevoked: (d, h, cls) => route(d, cls, () => cache.isDelegationRevoked(d, h, cls), () => cache.act.isDelegationRevoked(d, h)),
    isSessionDelegationAccepted: (p, h, cls) => route(p, cls, () => cache.isSessionDelegationAccepted(p, h, cls), () => cache.act.isSessionDelegationAccepted(p, h)),
    act,
    invalidate: (s) => cache.invalidate(s),
  };
}
