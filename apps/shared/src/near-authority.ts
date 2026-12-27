// THE AUTHORITY CHECKS, RUN BESIDE THE CHAIN (Ring 0 spec 466 L29).
//
// One check is several chain questions in order: the block, the account's code, its custody epoch, then the block,
// the code and the signature. Each waits for the one before it, so a Worker far from its chain paid the whole
// distance six times. Here the SAME checker (`estateAuthority`: one reader, one observation cache, the same
// freshness policy, the same refusals) runs in an object placed near the chain, and the caller crosses once.
//
//  - It decides nothing of its own. The answers are chain-state's, with the observation each rested on.
//  - It names the contract set it reads, and refuses a caller that names another.
//  - A call that fails is a refusal. There is no second mechanism.
//  - It keeps nothing on disk. Losing it costs a chain read.
//
// The object class itself is in the vault's Worker (`apps/vault/src/authority-reads.ts`); the runtime binds the same
// one, so an answer proved for one is not proved again for the other within the policy's own bound.
import { timeCall } from './call-times.js';
import { nearObjects } from './near-objects.js';
import type { ActAuthorityReads, ChainAuthorityReader, ReadClass } from '@agenticprimitives/chain-state';
import type { Address, Hex } from 'viem';
import { epochlessAccountsAllowed } from './epochless-accounts';
import { deploymentOf, estateAuthority, failClosedActReads, readClassReads, type AuthorityEnv, type EstateAuthority } from './authority-observations';

/** What the object answers. `scope` is the caller's contract set; another object's answer is never accepted for it. */
export interface NearAuthority {
  read<K extends keyof ActAuthorityReads>(scope: string, cls: ReadClass | 'act', what: K, args: Parameters<ActAuthorityReads[K]>): Promise<Awaited<ReturnType<ActAuthorityReads[K]>>>;
  revoked(scope: string, hash: Hex): ReturnType<ChainAuthorityReader['isDelegationRevoked']>;
  accepted(scope: string, principal: Address, hash: Hex): ReturnType<ChainAuthorityReader['isSessionDelegationAccepted']>;
}
/** The binding, as a Worker sees it (a Durable Object namespace of `AuthorityReads`). */
export interface NearAuthorityNamespace {
  idFromName(name: string): unknown;
  get(id: never, options?: { locationHint?: never }): NearAuthority;
}
export interface NearAuthorityEnv extends AuthorityEnv {
  AUTHORITY_READS?: NearAuthorityNamespace;
  /** The objects beside the estate's chain (`near-objects.ts`): a region, or a region and a list. */
  AUTHORITY_READS_NEAR?: string;
}

/** The contract set, the signature validator and the epoch-less declaration: each changes what an answer means. */
export const nearScopeOf = (env: AuthorityEnv): string => `${deploymentOf(env)}|usv:${String(env.UNIVERSAL_SIGNATURE_VALIDATOR ?? '').toLowerCase()}|epochless:${epochlessAccountsAllowed(env) ? 'served' : 'refused'}`;

/** The object that reads for `subject`, or null when this deployment declares none (it then reads for itself). One
 *  subject is always asked of the same object, so its answers are shared; few objects, so they stay in memory. */
export function nearAuthority(env: NearAuthorityEnv, subject: string): NearAuthority | null {
  const ns = env.AUTHORITY_READS;
  if (!ns) return null;
  const { hint, numbers } = nearObjects(env.AUTHORITY_READS_NEAR, 'AUTHORITY_READS_NEAR');
  const n = Number.parseInt(subject.slice(-2), 16);
  const which = numbers[(Number.isInteger(n) ? n : 0) % numbers.length]!;
  return ns.get(ns.idFromName(`authority-${which}@${hint ?? 'any'}`) as never, hint ? { locationHint: hint as never } : undefined);
}

/** The reads of one class through the near object. A call that does not come back is chain-state's own refusal. */
export function nearReads(env: NearAuthorityEnv, cls: ReadClass | 'act'): ActAuthorityReads {
  const scope = nearScopeOf(env);
  const refused = failClosedActReads('authority-reads-unavailable', Number(env.CHAIN_ID) || 0);
  type Answer<K extends keyof ActAuthorityReads> = Awaited<ReturnType<ActAuthorityReads[K]>>;
  const ask = async <K extends keyof ActAuthorityReads>(what: K, subject: string, args: Parameters<ActAuthorityReads[K]>): Promise<Answer<K>> => {
    try { return await timeCall(`chain ${what}`, () => (nearAuthority(env, subject) as NearAuthority).read(scope, cls, what, args)); }
    catch { return await (refused[what] as unknown as (...a: unknown[]) => Promise<Answer<K>>)(...args); }
  };
  return {
    readCustodyEpoch: (subject) => ask('readCustodyEpoch', subject, [subject]),
    verifySignature: (input) => ask('verifySignature', input.signer, [input]),
    isDelegationRevoked: (delegator, hash) => ask('isDelegationRevoked', delegator, [delegator, hash]),
    isSessionDelegationAccepted: (principal, hash) => ask('isSessionDelegationAccepted', principal, [principal, hash]),
  };
}

/** The object's side: the estate's own checker, for callers that name its contract set. */
export function nearAuthorityOf(env: AuthorityEnv, authority: () => EstateAuthority | null = () => estateAuthority(env)): NearAuthority {
  const mine = (scope: string): EstateAuthority => {
    const a = authority();
    if (!a) throw new Error('authority reads are not configured');
    if (scope !== nearScopeOf(env)) throw new Error('authority reads: another contract set');
    return a;
  };
  return {
    async read(scope, cls, what, args) {
      const a = mine(scope);
      const reads = cls === 'act' ? a.cache.act : readClassReads(a.cache, cls);
      if (!Object.hasOwn(METHODS, what)) throw new Error('authority reads: no such read');
      return await (reads[what] as unknown as (...x: unknown[]) => Promise<never>)(...args);
    },
    async revoked(scope, hash) { return await mine(scope).reader.isDelegationRevoked(hash); },
    async accepted(scope, principal, hash) { return await mine(scope).reader.isSessionDelegationAccepted(principal, hash); },
  };
}
const METHODS: Record<keyof ActAuthorityReads, true> = { readCustodyEpoch: true, verifySignature: true, isDelegationRevoked: true, isSessionDelegationAccepted: true };
