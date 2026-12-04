// The shared provider classifies account code and custody epochs at one block. The estate
// decides whether a proven pre-reset contract can use the development-only fresh-read allowance.
import type { Address, Hex } from 'viem';
import { DEFAULT_FRESHNESS_POLICY, type AuthorityObservationCache, type AuthorityObservationV1,
  type ChainProvider, type FreshnessPolicyV1, type ReadClass } from '@agenticprimitives/chain-state';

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

export const refusalWords = (account: string): string =>
  `account ${account.toLowerCase()} runs an AgentAccount implementation with no custodyEpoch() (chartered before the generation-4 reset), ` +
  'and this estate does not serve pre-reset accounts (only a development estate that declares LEGACY_VAULT_KEY_BINDINGS = ' +
  `"${PRE_RESET_ALLOWANCE}" does). The owner must move the account to the current implementation; until then every authority read about it is refused.`;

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

/** Apply the estate's legacy policy only to the confirmed reading from the shared provider. */
export function epochlessAwareProvider(
  provider: ChainProvider,
  opts: { allow: boolean; ledger: EpochlessLedger; log?: (line: string) => void },
): ChainProvider {
  return {
    ...provider,
    async readCustodyEpoch(account) {
      const reading = await provider.readCustodyEpoch(account);
      const { value, blockNumber } = reading;
      if (!(value.codeClass === 'contract' && value.noCustodyEpoch && value.custodyEpoch === null)) {
        opts.ledger.clear(account);
        return reading;
      }
      if (opts.allow) {
        opts.ledger.noteServed(account, blockNumber);
        return { ...reading, value: { codeClass: value.codeClass, custodyEpoch: 0n } };
      }
      opts.ledger.noteRefused(account, blockNumber);
      const key = account.toLowerCase();
      if (!loggedRefusals.has(key)) {
        loggedRefusals.add(key);
        (opts.log ?? console.error)(`[authority] REFUSED ${refusalWords(account)}`);
      }
      return reading;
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
  const route = async <T extends { observation: AuthorityObservationV1 }>(subject: Address, cls: ReadClass, viaClass: () => Promise<T>, fresh: () => Promise<T>): Promise<T> => {
    if (!holds(cls)) return viaClass();
    await cache.readCustodyEpoch(subject, cls);
    return ledger.isServedEpochless(subject) ? fresh() : viaClass();
  };
  return {
    readCustodyEpoch: (s, cls) => cache.readCustodyEpoch(s, cls),
    verifySignature: (input, cls) => route(input.signer, cls, () => cache.verifySignature(input, cls), () => cache.act.verifySignature(input)),
    isDelegationRevoked: (d, h, cls) => route(d, cls, () => cache.isDelegationRevoked(d, h, cls), () => cache.act.isDelegationRevoked(d, h)),
    isSessionDelegationAccepted: (p, h, cls) => route(p, cls, () => cache.isSessionDelegationAccepted(p, h, cls), () => cache.act.isSessionDelegationAccepted(p, h)),
    act: cache.act,
    invalidate: (s) => cache.invalidate(s),
  };
}
