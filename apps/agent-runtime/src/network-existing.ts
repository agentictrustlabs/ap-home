import { networkSite } from '@ap-home/shared/network-mandate';
// A private display of a relationship the two people already hold. No
// registration, friendship mutation, grant redemption or social indexing.
import { delegationOfWire, verifyDelegationWire, type DelegationWireLike } from '@agenticprimitives/a2a';
import {
  buildVaultRecordScopeCaveat,
  decodeTimestampTerms,
  encodeTimestampTerms,
  encodeValueTerms,
  hashDelegation,
  ROOT_AUTHORITY,
} from '@agenticprimitives/delegation';
import { actReadsOf, observedWireChecks, type AuthorityEnv } from '@ap-home/shared/authority-observations';
import { context } from '@ap-home/shared/network-mandate';
import {
  asFriendOffer,
  checkFriendHalf,
  friendOfferRecordType,
  FRIEND_GRANT_SCOPE,
  FRIEND_OFFER_PREFIX,
  OTHER_HALF_CHECK_MAX,
  resolveFriendship,
  type FriendHalf,
} from 'ap-network/friends';
import type { State } from 'ap-network';
import { keccak256, toBytes, type Address, type Hex } from 'viem';
import type { FriendsDeps } from './friends.js';
import { enforcersFromEnv } from './org-wire.js';
import { vaultServerId } from './vault-server-id.js';

type Env = AuthorityEnv & {
  HARNESS_AGENT_SA?: string;
  VAULT_SERVER_ID?: string;
  TIMESTAMP_ENFORCER?: string;
  VALUE_ENFORCER?: string;
};
export type ExistingPort = {
  candidates(owner: Address): Promise<Address[]>;
  reciprocal(owner: Address, peer: Address, permitted: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean>;
};
const person = (id: unknown): id is Address =>
  typeof id === 'string' && /^0x[a-f0-9]{40}$/.test(id) && !/^0x0{39}[01]$/.test(id);
const word = (s: unknown): s is Hex => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s);

// Match the original Home grant verbatim, including its one read scope.
// This verifier validates the relationship without exercising that scope.
async function liveGrant(env: Env, from: Address, to: Address, grant: unknown, authority: Hex) {
  const w = grant as DelegationWireLike;
  const site = networkSite(env);
  const dm = env.DELEGATION_MANAGER?.toLowerCase();
  const enforcers = enforcersFromEnv(env as Record<string, string | undefined>);
  if (
    !site ||
    !person(dm) ||
    !person(enforcers.timestamp) ||
    !person(enforcers.value) ||
    w?.delegator?.toLowerCase() !== from ||
    w.delegate?.toLowerCase() !== to ||
    w.authority !== authority ||
    typeof w.salt !== 'string' ||
    !/^\d{1,78}$/.test(w.salt) ||
    BigInt(w.salt) >= 2n ** 256n ||
    !/^0x(?:[0-9a-fA-F]{2}){1,4096}$/.test(w.signature) ||
    !Array.isArray(w.caveats) ||
    w.caveats.length !== 3 ||
    w.caveats.some((c) => c.args !== undefined && c.args !== '0x')
  )
    return;
  const [scope, time, value] = w.caveats;
  if (!scope || !time || !value) return;
  const expected = buildVaultRecordScopeCaveat([
    { server: vaultServerId(env), resources: [FRIEND_GRANT_SCOPE], ops: ['read'] },
  ]);
  if (
    scope.enforcer.toLowerCase() !== expected.enforcer.toLowerCase() ||
    scope.terms !== expected.terms ||
    time.enforcer.toLowerCase() !== enforcers.timestamp ||
    time.terms.length !== 130 ||
    value.enforcer.toLowerCase() !== enforcers.value ||
    value.terms !== encodeValueTerms(0n)
  )
    return;
  const { validUntil } = decodeTimestampTerms(time.terms);
  const until = Number(validUntil);
  if (!Number.isSafeInteger(until) || time.terms !== encodeTimestampTerms(0, until) || until * 1000 <= Date.now()) return;
  const digest = hashDelegation(delegationOfWire(w), site.chainId, dm);
  const live = await verifyDelegationWire({
    wire: w,
    expectedDelegator: from,
    expectedDelegate: to,
    enforcers,
    checks: { digest: (d) => hashDelegation(d, site.chainId, dm), ...observedWireChecks(actReadsOf(env)) },
  });
  if (live && until * 1000 > Date.now()) return { digest, until };
}

export function existingFriendships(env: Env, deps: Pick<FriendsDeps, 'survey' | 'readSubjectRecord'>): ExistingPort {
  const read = deps.readSubjectRecord;
  async function currentHalf(issuer: string, peer: string, signal?: AbortSignal): Promise<FriendHalf> {
    const unavailable: FriendHalf = { issuer, peer, status: 'unavailable' };
    if (signal?.aborted || !read || !person(issuer) || !person(peer) || issuer === peer) return unavailable;
    const record = await read(issuer, friendOfferRecordType(peer));
    if (signal?.aborted) return unavailable;
    const offer = asFriendOffer(record);
    if (
      !offer ||
      offer.legacy ||
      offer.status !== 'standing' ||
      offer.offeredTo !== peer ||
      !offer.offeredAt ||
      offer.offeredAt > Date.now() ||
      !word(offer.grantDigest)
    )
      return unavailable;
    const via = (record as { viaInvitation?: { invitation: Hex; root: DelegationWireLike } }).viaInvitation;
    if (via === undefined) {
      return checkFriendHalf(
        issuer,
        peer,
        record,
        async (c) => (await liveGrant(env, issuer, peer, c.delegation, ROOT_AUTHORITY))?.digest === c.digest,
      );
    }
    // A redeemed email invitation has two signed links: inviter to harness,
    // then harness to the exact recipient. Removing the root stops this path.
    const harness = env.HARNESS_AGENT_SA?.toLowerCase();
    if (
      !person(harness) ||
      !word(via?.invitation) ||
      harness === issuer ||
      harness === peer ||
      via.root?.salt !== BigInt(via.invitation).toString() ||
      offer.delegation.salt !== BigInt(keccak256(toBytes(via.invitation + ':' + peer))).toString()
    )
      return unavailable;
    const root = await liveGrant(env, issuer, harness, via.root, ROOT_AUTHORITY);
    if (signal?.aborted || !root) return unavailable;
    const leaf = await liveGrant(env, harness, peer, offer.delegation, root.digest);
    if (signal?.aborted || !leaf || leaf.digest !== offer.grantDigest || leaf.until !== root.until) return unavailable;
    const redeemed = (await read(issuer, 'friend:invitation:' + via.invitation)) as {
      type: string;
      status: string;
      invitation: string;
      redeemedBy: string;
      redeemedAt: number;
      expiresAt: number;
      grantDigest: string;
    } | null;
    if (
      redeemed?.type !== 'ap.friend-invitation-offer.v1' ||
      redeemed.status !== 'redeemed' ||
      redeemed.invitation !== via.invitation ||
      redeemed.redeemedBy !== peer ||
      redeemed.grantDigest !== root.digest ||
      redeemed.redeemedAt !== offer.offeredAt ||
      !(redeemed.redeemedAt < redeemed.expiresAt) ||
      Math.floor(redeemed.expiresAt / 1000) + 365 * 86400 !== root.until
    )
      return unavailable;
    return { issuer, peer, status: 'standing' };
  }
  return {
    async candidates(owner) {
      if (!deps.survey) return [];
      const ids = (await deps.survey(owner)).flatMap(({ recordType: key }) => {
        const id = key.startsWith(FRIEND_OFFER_PREFIX) ? key.slice(FRIEND_OFFER_PREFIX.length) : null;
        return person(id) && id !== owner ? [id] : [];
      });
      return [...new Set(ids)].slice(0, OTHER_HALF_CHECK_MAX);
    },
    async reciprocal(owner, peer, permitted, signal) {
      const mine = await currentHalf(owner, peer, signal);
      if (mine.status !== 'standing' || signal?.aborted || !(await permitted()) || signal?.aborted) return false;
      return (
        (await resolveFriendship(owner, peer, {
          currentHalf: (from, to) => (from === owner ? Promise.resolve(mine) : currentHalf(from, to, signal)),
        })) === 'friends'
      );
    },
  };
}

export const includesExisting = (state: State, owner: string) =>
  state.owner === owner && state.context === context && state.profile.includeExisting === true;

// Start the clock before any optional I/O. Late checks cannot release names,
// schedule another batch, or stall the primary network view.
export async function boundedExisting<T>(work: (signal: AbortSignal) => Promise<T>, fallback: T): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      resolve(fallback);
    }, 3000);
  });
  try {
    return await Promise.race([work(stop.signal), deadline]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}
