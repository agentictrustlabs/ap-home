// THE ESTATE'S MEMBERSHIP ISSUANCE, the runtime's side (docs/runbooks/connect-credential-acts.md). The runtime is the
// workload: it saw the custody session, it builds the credential the issuer's records require, and it asks the key
// service to sign it. It cannot approve itself: the signature needs evidence from the independent authority, which
// rebuilds the same credential from the issuer vault's own records (`membershipBadge` below, one definition for both).
// The status slot, the issuance record and publication belong to the private issuer harness (apps/vault
// estate-membership-issuance.ts); this side sends it references and the signed credential, nothing else.
import { bitstringStatusEntries, credentialDigestOf, VC_JOSE_SUITE, type VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import { statusListUrl } from '@ap-home/shared/estate-issuer-names';
import {
  ESTATE_CREDENTIAL_TYPES, estateCredentialType, estateEvidenceFor, type EstateCredentialTypeId, type EstateIssuanceKey, type EstateCredentialTypeRow, type EstateEvidence,
} from './estate-credential-types.js';
import type { ApprovedEstateBadge } from './evidence/estate-badge.js';
import type { MembershipCustody, MembershipIssuer } from './estate-membership-home.js';
import { decodeReserved } from './reserved-evidence.js';
import { reservedOperation } from '@ap-home/shared/person-access';
import type { EstateBadgeOrder } from './evidence/client.js';

type Hex32 = `0x${string}`;
type Slots = readonly { list: string; index: number }[];
export interface MembershipIssuerSettings {
  estate: string; estateName: string; homeOrigin: string; chainId: number;
  /** The Connect service agent, and its vc+jwt key as the DID names it and as the key service knows it. */
  issuer: `0x${string}`; keyId: string; akcsKeyId: string;
}
export type HarnessReply =
  | { state: 'open'; connection: { member: string; operation: Hex32; observedAt: number; expiresAt: number }; slots: Slots }
  /** From `open` only: not a refusal. The chain has not made final what the issuer must read; ask again shortly. */
  | { state: 'not_yet'; reason: string }
  | { state: 'pending'; operation: Hex32 }
  | { state: 'delivered'; operation: Hex32; credential: string };
/** What the runtime sends to open an issuance. The member type's proposal is exactly what it was before the estate
 *  issued a second type (`custody`, no `type`); any other row names its `type` and carries that row's evidence. */
export type HarnessProposal = { member: string; operation: Hex32; observedAt: number; expiresAt: number } &
  ({ custody: MembershipCustody } | { type: Exclude<EstateIssuanceKey, 'member'>; receipt: string });
export interface MembershipHarness {
  open(proposal: HarnessProposal): Promise<HarnessReply>;
  record(input: { operation: Hex32; credential: string }): Promise<HarnessReply>;
  advance(operation: Hex32): Promise<HarnessReply>;
}

/** The credential's id: a UUID (version 8) fixed by the operation, so every party derives the same document. */
export const membershipCredentialId = (operation: string): string => {
  if (!/^0x[0-9a-f]{64}$/.test(operation)) throw new TypeError('An operation is a 32-byte digest');
  const h = operation.slice(2, 34).split('');
  h[12] = '8';
  h[16] = '89ab'[parseInt(h[16]!, 16) & 3]!;
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
};

/** The one unsecured credential a connection and its reserved slots allow, for one row of the estate's table. Pure:
 *  the runtime signs it, the issuer harness compares what was signed with it, and the independent approver hands it to
 *  the evidence authority. */
export function estateCredential(row: EstateCredentialTypeRow, s: MembershipIssuerSettings, connection: { member: string; operation: string; observedAt: number }, slots: Slots, receipt?: string) {
  const [vc] = slots;
  if (slots.length !== 2 || vc?.list !== s.keyId) throw new TypeError('The reservation is not this issuer’s');
  return row.build({
    homeOrigin: s.homeOrigin, issuerDid: `did:web:${new URL(s.homeOrigin).hostname}:a:${s.issuer.toLowerCase()}`,
    estateName: s.estateName, chainId: s.chainId, member: connection.member, id: membershipCredentialId(connection.operation),
    from: connection.observedAt, ...(row.key === 'name' && receipt !== undefined ? { name: receipt } : {}),
    credentialStatus: bitstringStatusEntries({ index: vc.index,
      revocationList: statusListUrl(s.homeOrigin, s.keyId, 'revocation'), suspensionList: statusListUrl(s.homeOrigin, s.keyId, 'suspension') }),
  });
}
/** The member row's credential. */
export const membershipBadge = (s: MembershipIssuerSettings, connection: { member: string; operation: string; observedAt: number }, slots: Slots) =>
  estateCredential(ESTATE_CREDENTIAL_TYPES.member, s, connection, slots);

/**
 * For the independent approver (evidence/estate-approver-reads.ts): the badge rebuilt from what the issuer vault kept
 * (its `approval(operation)` read). It has no facet: the approver puts in the one it resolved itself. Whether the member is
 * accepted and the custody session current is the approver's own check (`readConnection`), never answered here.
 */
export type KeptEstateBadge = Omit<ApprovedEstateBadge, 'facet'>;
export function approvedMembershipBadge(s: MembershipIssuerSettings,
  kept: { type?: EstateIssuanceKey; connection: { member: string; operation: string; observedAt: number }; evidence?: object; reservation: ApprovedEstateBadge['reservation'] }): KeptEstateBadge {
  const row = estateCredentialType(kept.type ?? 'member');
  const { definition, policy } = row.profile(s.homeOrigin);
  if (kept.reservation.operation !== kept.connection.operation) throw new TypeError('The reservation is another connection’s');
  return { credential: estateCredential(row, s, kept.connection, kept.reservation.slots, (kept.evidence as { receipt?: string } | undefined)?.receipt), definition, policy, reservation: kept.reservation };
}

export interface MembershipIssuerPorts {
  settings: MembershipIssuerSettings;
  now(): number; // ms
  harness: MembershipHarness;
  /** The issuer's vc+jwt facet as it is live on chain now, or null. */
  facet(): Promise<VcJwtIssuerFacet | null>;
  /** `signApprovedEstateBadge` over this deployment's issuing dependencies. Throws when the authority declines. */
  sign(order: EstateBadgeOrder, credential: Record<string, unknown>, facet: VcJwtIssuerFacet): Promise<{ jwt: string; digest: string }>;
  /** The pause between two asks while the issuer answers "not yet". Default: a timer. */
  wait?(ms: number): Promise<void>;
}

/** How often an issuance that is "not yet" is asked again inside one request, and the pause before each new ask
 *  (spec 466 L6). The common case is the issuer's finality reader one block behind this runtime's own reading, on a
 *  chain that seals a block a second after a transaction: the first asks are close together. The later ones cover
 *  an issuer whose own act is in flight. 30 s in all. An attempt's id names its place in the row as well as its
 *  second, so two asks in one second are two attempts. */
export const NOT_YET_WAITS_MS = [250, 250, 500, 1_000, 1_000, 2_000, 3_000, 5_000, 8_000, 9_000] as const;
/** A signed credential whose delivery is not settled yet: most often another request of the same person is storing it at
 *  this moment, and has finished by the time this answer arrives: so the first ask is made at once. It is asked for again
 *  here (`advance`, the same question a page would ask), this often and no more. */
export const SETTLING_WAITS_MS = [0, 700, 1_800] as const;
export const NOT_YET_TRIES = NOT_YET_WAITS_MS.length + 1;

/**
 * Issue for a connection the route has just verified (a custody-grade session whose credential custodies the member's
 * agent on chain now). `order.operation` names the connection; the harness decides which issuance is in flight for
 * the member, so a retry never reserves a second slot or signs a second credential.
 */
export function createMembershipIssuer(ports: MembershipIssuerPorts): MembershipIssuer {
  const { settings, harness } = ports;
  const answer = (r: HarnessReply) => r.state === 'delivered' ? { credential: r.credential } : r.state === 'pending' ? { pending: true as const, signed: true as const }   // the harness holds the signed credential
    : r.state === 'not_yet' ? { pending: true as const } : null;
  const wait = ports.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const settled = async (reply: HarnessReply): Promise<HarnessReply> => {
    let r = reply;
    for (const ms of SETTLING_WAITS_MS) {
      if (r.state !== 'pending') break;
      await wait(ms);
      // The credential is signed and kept, whatever this ask says: a failed ask leaves the answer "pending".
      try { r = await harness.advance(r.operation); } catch { break; }
    }
    return r;
  };
  return { async issue(order) {
    // Which step answered nothing, for the operator's log: a fixed word, never a member, a receipt or an answer.
    let stage = 'order';
    const none = (word: string, error?: unknown) => {
      console.warn(JSON.stringify({ kind: 'estate_issue_none', type: order.type ?? 'member', stage: word,
        ...(error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(error.message) ? { error: error.message } : {}) }));
      return null;
    };
    try {
      if (order.chainId !== settings.chainId || order.member === settings.issuer.toLowerCase()) return none('order');
      // The row this order names (the member row when it names none), and the evidence that row is issued from. An
      // order without its row's evidence is refused here, before anything is opened: an email order with no receipt
      // reserves no slot.
      const row = estateCredentialType(order.type ?? 'member');
      const evidence: EstateEvidence | null = estateEvidenceFor(row, order);
      if (!evidence) return none('evidence');
      stage = 'open';
      // NOT YET IS NOT A REFUSAL (spec 466 L6). The issuer reads the member's custody at a FINAL head, and a new
      // agent was deployed seconds ago in a block that is not final yet; once an hour the issuer also has no final
      // head of its own for about a minute. Both pass by themselves. The same question is asked again here, a
      // bounded number of times, each a whole new proposal with its own time (nothing was kept for the one before).
      // Still not yet after the last ask: the person's page is told "pending", which it asks about again by itself.
      const reserved = evidence.kind === 'reserved-session' ? decodeReserved(evidence.receipt).proof : null;
      if (reserved && (reserved.owner !== order.member || reserved.issuer !== settings.issuer ||
          reservedOperation(reserved) !== order.operation)) return none('reserved_scope');
      let opened: HarnessReply | undefined;
      for (let attempt = 1; ; attempt++) {
        const observedAt = reserved?.created ?? Math.floor(ports.now() / 1000);
        opened = await harness.open({ member: order.member, observedAt, expiresAt: observedAt + 300,
          ...(evidence.kind === 'custody-session' ? { custody: evidence.custody } : { type: row.key as Exclude<EstateIssuanceKey, 'member'>, receipt: evidence.receipt }),
          operation: reserved ? order.operation : credentialDigestOf({ type: 'EstateMembershipAttemptV1', connection: order.operation, observedAt, ...(attempt > 1 ? { attempt } : {}) }) as Hex32 });
        if (opened.state !== 'not_yet') break;
        if (attempt >= NOT_YET_TRIES) {
          console.warn(JSON.stringify({ kind: 'estate_issue_not_yet', type: order.type ?? 'member', tries: attempt,
            ...(/^[a-z][a-z0-9_]{0,63}$/.test(opened.reason) ? { reason: opened.reason } : {}) }));
          return { pending: true as const };
        }
        await wait(NOT_YET_WAITS_MS[attempt - 1]!);
      }
      if (opened.state !== 'open') return answer(await settled(opened));
      const { connection, slots } = opened;
      if (connection.member !== order.member) return none('open_other_member');
      if (reserved && connection.operation !== order.operation) return none('reserved_operation');
      stage = 'facet';
      const facet = await ports.facet();
      if (!facet || facet.suite !== VC_JOSE_SUITE || facet.keyId !== settings.keyId || facet.subjectAgent.toLowerCase() !== settings.issuer.toLowerCase()) return none('facet_not_live');
      if (!facet.credentialTypes || !row.facetCredentialTypes.every((type) => facet.credentialTypes!.includes(type))) return none('facet_types');
      const credential = estateCredential(row, settings, connection, slots, evidence.kind === 'name-ownership' ? evidence.receipt : undefined);
      stage = 'sign';
      const signed = await ports.sign({ kind: 'estate-membership', ...(reserved && { profile: 'reserved' as const }), credentialType: row.typeId as EstateCredentialTypeId, subject: settings.issuer.toLowerCase() as `0x${string}`,
        member: connection.member as `0x${string}`, keyId: settings.keyId, akcsKeyId: settings.akcsKeyId, operation: connection.operation }, credential, facet);
      if (signed.digest !== credentialDigestOf(credential)) return none('signed_other_credential');
      stage = 'record';
      return answer(await settled(await harness.record({ operation: connection.operation, credential: signed.jwt })));
    } catch (e) {
      // Declined, unavailable or raced: nothing is held, and the next connection resumes from the harness's record.
      return none(stage, e);
    }
  } };
}

/** The harness over its private binding. The caller token is this ceremony's own; it opens nothing else. */
export function membershipHarness(service: { fetch(request: Request): Promise<Response> }, token: string): MembershipHarness {
  const call = async (path: string, body: unknown): Promise<HarnessReply> => {
    let r: Response, text: string;
    // `redirect: 'manual'`, never `'error'`: workerd refuses to build a request with `'error'` (Node accepts it, so a
    // Node test does not see this). A redirect is still never followed: any status but 200 is refused below.
    try {
      r = await service.fetch(new Request('https://estate-membership-issuer.internal/v1/estate-membership/' + path, {
        method: 'POST', redirect: 'manual', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      text = await r.text();
    } catch { throw Error('membership_host_unreachable'); }
    if (r.status !== 200 || text.length > 20_000) throw Error(r.status === 403 ? 'membership_issue_refused' : 'membership_host_status_' + r.status);
    let out: HarnessReply;
    try { out = JSON.parse(text) as HarnessReply; } catch { throw Error('membership_host_reply'); }
    if (!['open', 'pending', 'delivered'].includes(out?.state) &&
        !(path === 'open' && out?.state === 'not_yet' && typeof out.reason === 'string')) throw Error('membership_issue_refused');
    return out;
  };
  return { open: (p) => call('open', p), record: (i) => call('record', i), advance: (operation) => call('advance', { operation }) };
}
