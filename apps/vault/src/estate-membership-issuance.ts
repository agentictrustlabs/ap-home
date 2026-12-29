// THE ESTATE'S MEMBERSHIP ISSUANCE, the issuer vault's side (spec 462 §3, docs/runbooks/connect-credential-acts.md).
// Private issuer harness only: it is constructed with the issuer vault and the status acts, and it is reached only by
// the estate runtime's own caller. It never signs and never approves. It keeps, per connection:
//   - the connection as first observed (fixed times, never refreshed by a read),
//   - the two reserved status slots,
//   - the signed credential once the runtime returns it, and the issuer's `ap.issuance.v1` record,
//   - the confirmed publication it was delivered against.
//
// ISSUANCE IS SILENT IN PUBLIC (Ring 0 spec 465 §6.2.0). Nothing here sends a transaction, re-signs a list, moves the
// issuer's head or asks the observer. The status lists are published with every unused entry already reading
// "valid", so a new credential needs no public change to be checkable. An issuance writes two private records (the
// `ap.issuance.v1` record and the origin kept for the next scheduled act) and is delivered against the publication
// that is confirmed NOW, or stays pending. The head moves only on the operator's clock
// (issuer-scheduled-publication.ts). No member identifier leaves the vault.
//
// ONE PATH, SEVERAL TYPES (Ring 0 spec 465 D1, §6.3 rule 7). The estate issues every row of its credential type table
// (@ap-home/shared/estate-credential-types) through this one harness. A row is an entry of `options.types`: its
// pinned policy digest, its acceptance rule and its credential builder. What is kept per issuance is the same for
// every row, except the evidence. A deployed member presents custody and an email or reserved row presents its own receipt.
// One issuance is in flight per (type, member). Records of the member row are stored exactly as before the table.
import { ESTATE_CREDENTIAL_TYPE_NAMES, isEstateCredentialTypeKey, type EstateIssuanceKey } from '@ap-home/shared/estate-credential-types';
import { isReservedReceipt } from '../../agent-runtime/src/estate-credential-types.js';
import { credentialDigestOf as digest, type CredentialStatusOrigin, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { PUBLICATION_RECORD_PREFIX, type KeyAhead } from './credential-status-store.js';
import { HEAD_NOT_FINAL, type createIssuerStatusActs } from './credential-status-acts.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

type Acts = ReturnType<typeof createIssuerStatusActs>;
type Slots = CredentialStatusOrigin['slots'];

export interface MembershipConnection { estate: string; chainId: number; member: string; operation: Hex32; observedAt: number; expiresAt: number }
/** The credential the member's session was proved by, as the chain names it: a custodian address or a passkey digest.
 *  Public on chain, so naming one proves nothing by itself; the member rule reads whether it custodies the member now. */
export type MemberCustody = { kind: 'eoa'; address: string } | { kind: 'passkey'; digest: string };
/** What the issuer was shown for one issuance, by the row's evidence kind. Kept with the first observation, so the
 *  independent approver rechecks the same thing: the custody credential on chain, or the mailbox receipt. */
export type IssuanceEvidence = { kind: 'custody-session'; custody: MemberCustody } | { kind: 'mailbox-challenge'; receipt: string }
  | { kind: 'reserved-session'; receipt: string }
  /** `receipt` is the name; the operator's own registry read is the check. */
  | { kind: 'name-ownership'; receipt: string };
type OtherType = Exclude<EstateIssuanceKey, 'member'>;
const isIssuanceKey = (v: unknown): v is EstateIssuanceKey => v === 'reserved' || isEstateCredentialTypeKey(v);
export interface MembershipDelivery {
  type: 'EstateMembershipDeliveryV1';
  issuer: string;
  policyDigest: Hex32;
  connection: MembershipConnection;
  /** The row of the estate's table. Absent for the member row, whose record is stored as it always was. */
  credentialType?: OtherType;
  /** The member row's evidence: the credential the session was proved by. */
  custody?: MemberCustody;
  /** Email uses a compact JWS. Reserved membership uses only its own account-control receipt. */
  receipt?: string;
  slots: Slots;
  signed?: { credential: string; credentialDigest: Hex32; issuedAt: number; until: number };
  /** Delivered: the observer's receipt and the head sequence of the confirmed publication it was delivered against. */
  confirmed?: { receiptDigest: Hex32; sequence: number; at: number };
}
/** Why an issuance could not be opened YET (spec 466 L6). Fixed words. Nothing was kept or reserved. */
export type NotYetReason =
  /** The member's agent is not on the estate's chain at a final head yet (it was deployed in a block not yet final). */
  | 'custody_not_final'
  /** The issuer has no final head to reserve a slot under at the moment (a scheduled act is in flight). */
  | 'head_not_final';
export type MembershipIssuanceReply =
  | { state: 'open'; connection: MembershipConnection; slots: Slots }
  /** Only from `open`: not a refusal. The same proposal, made again a little later, may be accepted. */
  | { state: 'not_yet'; reason: NotYetReason }
  | { state: 'pending'; operation: Hex32 }
  | { state: 'delivered'; operation: Hex32; credential: string };

/** One row of the estate's credential type table, as this harness needs it. */
export interface IssuanceType {
  /** The operator's pin: the digest of the row's policy for this Home. */
  policyDigest: Hex32;
  /** The row's rule, checked by the operator now, with its own readers: for the member row this credential
   *  custodies the member's agent on the estate's chain; for the email row the receipt is the estate's own, for this
   *  agent, fresh, and spent for no other issuance. The runtime's word alone is not acceptance. */
  accept(connection: MembershipConnection, evidence: IssuanceEvidence): Promise<boolean>;
  /** Asked only after `accept` said no: is that "no" only because the estate's chain has not made what the rule
   *  reads final yet? The operator's own read at a verified head. It never accepts anything: true turns a refusal
   *  into "not yet", and the next `open` runs the rule again from the start. Absent: every "no" is a refusal. */
  notYet?(connection: MembershipConnection, evidence: IssuanceEvidence): Promise<boolean>;
  /** The unsecured credential these records require: the row's builder over the estate's pinned profile. The
   *  independent approver rebuilds the same one from the same records. */
  badge(connection: MembershipConnection, slots: Slots, evidence: IssuanceEvidence): Record<string, unknown>;
  /** The validity that credential states, in Unix seconds (the row's `interval`). */
  interval(credential: Record<string, unknown>): { from: number; until: number } | null;
}
export interface MembershipIssuanceOptions {
  /** `enqueue` is the private inventory write; `covers` reads the confirmed publication. Neither changes the head. */
  acts: Pick<Acts, 'reserve' | 'enqueue' | 'covers'>;
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded'> & KeyAhead;
  /** Operator pins. `issuer` is the Connect agent's address; the chain is the estate's. */
  pins: { estate: string; chainId: number; issuer: string; publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string } };
  now(): number; // ms
  /** Called once at the start of a request, before anything is decided: the host may begin the readings every
   *  request needs (the chain's final state, the row's accreditation) so they run beside the first checks instead of
   *  after them. It decides nothing, returns nothing, and must not throw. `key` is the row an `open` names. */
  begin?(key?: EstateIssuanceKey): void;
  /** The pause while an `open` waits for the request that won the row. Default: a timer. */
  wait?(ms: number): Promise<void>;
  /** The rows this issuer issues. A type with no entry here is refused: nothing is opened, kept or reserved for it. */
  types: Partial<Record<EstateIssuanceKey, IssuanceType>>;
}

/** How long an `open` that lost the row to another `open` waits for the winner's signed credential: tries × pause. */
export const OPEN_JOIN_TRIES = 120;
export const OPEN_JOIN_WAIT_MS = 250;
/** And how many of those it leaves the winner to deliver what it signed, before delivering it itself. */
export const OPEN_JOIN_DELIVERY_TRIES = 12;
/** The same for an `open` that finds the credential signed already: the request that signed it is past its first write,
 *  so less is left to wait for. A credential nobody is delivering is delivered by this request a second later. */
export const OPEN_SIGNED_DELIVERY_TRIES = 4;
/** An unsigned issuance observed less than this long ago is taken to be in the hands of the request that opened it. */
export const OPEN_JOIN_YOUNG_SECONDS = 60;
const quiet = <T>(p: Promise<T>) => { p.catch(() => {}); return p; };
const refuse = (code: string): never => { throw Error(code); };
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const custodyOf = (v: unknown): MemberCustody | null => {
  const c = v as { kind?: unknown; address?: unknown; digest?: unknown } | null;
  if (!c || typeof c !== 'object' || Object.keys(c).length !== 2) return null;
  if (c.kind === 'eoa' && typeof c.address === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(c.address)) return { kind: 'eoa', address: c.address };
  if (c.kind === 'passkey' && hash(c.digest)) return { kind: 'passkey', digest: c.digest };
  return null;
};
const receiptOf = (v: unknown): string | null =>
  typeof v === 'string' && v.length <= 2048 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v) ? v : null;
const nameOf = (v: unknown): string | null => typeof v === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/.test(v) ? v : null;
const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export function createMembershipIssuance(options: MembershipIssuanceOptions) {
  const { acts, vault, now } = options;
  const pins = Object.freeze({ ...options.pins });
  const types = Object.freeze({ ...options.types });
  const keys = Object.keys(types);
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(pins.estate) || !Number.isSafeInteger(pins.chainId) || pins.chainId < 1 ||
      !/^0x[0-9a-f]{40}$/.test(pins.issuer) || !keys.length || !keys.every((k) => isIssuanceKey(k) && hash(types[k]?.policyDigest)) ||
      // Two rows never share a policy: a reservation made under one could otherwise be read as the other's.
      new Set(keys.map((k) => types[k as EstateIssuanceKey]!.policyDigest)).size !== keys.length) throw Error('invalid_membership_issuer');
  const owner = pins.issuer, issuer = 'eip155:' + pins.chainId + ':' + owner;
  const base = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'delivery:';
  const seconds = () => Math.floor(now() / 1000);
  /** The row a kept record belongs to. The member row's records carry no `credentialType`. */
  const keyOf = (d: MembershipDelivery): EstateIssuanceKey => d.credentialType ?? 'member';
  const evidenceOf = (d: MembershipDelivery): IssuanceEvidence | null => {
    if (keyOf(d) === 'member') { const custody = custodyOf(d.custody); return custody && d.receipt === undefined ? { kind: 'custody-session', custody } : null; }
    if (keyOf(d) === 'reserved') return isReservedReceipt(d.receipt) && d.custody === undefined
      ? { kind: 'reserved-session', receipt: d.receipt } : null;
    if (keyOf(d) === 'name') { const receipt = nameOf(d.receipt); return receipt && d.custody === undefined ? { kind: 'name-ownership', receipt } : null; }
    const receipt = receiptOf(d.receipt);
    return receipt && d.custody === undefined ? { kind: 'mailbox-challenge', receipt } : null;
  };

  async function load(operation: Hex32) {
    const row = await vault.readStored(owner, base + operation);
    if (!row) return null;
    const d = row.data as MembershipDelivery;
    const key = d?.type === 'EstateMembershipDeliveryV1' && (d.credentialType === undefined || (isIssuanceKey(d.credentialType) && (d.credentialType as string) !== 'member'))
      ? keyOf(d) : null;
    const t = key ? types[key] : undefined;
    if (row.deleted || !key || !t || d.issuer !== issuer || d.policyDigest !== t.policyDigest ||
        d.connection?.operation !== operation || !evidenceOf(d)) refuse('membership_delivery_invalid');
    return { d, rev: row.rev, key: key!, t: t! };
  }
  /** One step forward under compare-and-set. A lost race reads the winner; nothing is overwritten blindly. */
  async function save(operation: Hex32, rev: number, next: MembershipDelivery) {
    try { await vault.writeGuarded(owner, base + operation, next, { expectRev: rev }); return next; }
    catch (e) { if (e instanceof VaultRevConflictError) refuse('membership_delivery_changed'); throw e; }
  }
  // A kept proof is evidence of this operation only. Recheck it before approving,
  // accepting a signature or advancing an outstanding delivery through the private relay.
  async function recheckReserved(found: NonNullable<Awaited<ReturnType<typeof load>>>) {
    if (found.key !== 'reserved') return;
    const { connection } = found.d;
    const evidence = evidenceOf(found.d);
    if (!evidence || connection.chainId !== pins.chainId || connection.estate !== pins.estate ||
        connection.expiresAt !== connection.observedAt + 300 || connection.expiresAt <= seconds() ||
        await found.t.accept(structuredClone(connection), evidence) !== true) refuse('membership_not_accepted');
  }
  const usable = (d: MembershipDelivery) => d.signed ? seconds() < d.signed.until : seconds() < d.connection.expiresAt;

  /**
   * Open (or rejoin) the one issuance in flight for this (type, member). The first observation of a connection is the
   * one kept; a retry gets the same operation, slots and times. A new operation replaces it only when the old one can
   * no longer produce a credential (its evidence aged out unsigned) or its credential has expired (a renewal).
   *
   * A proposal with no `type` is the member row's and carries `custody`. Any other row names its `type` and carries
   * that row's evidence (`receipt` for email). A proposal that carries another row's evidence, or none, is refused
   * before anything is read.
   */
  async function open(proposal: { type?: OtherType; member: string; custody?: MemberCustody; receipt?: string; operation: Hex32; observedAt: number; expiresAt: number }): Promise<MembershipIssuanceReply> {
    const { member, operation, observedAt, expiresAt } = proposal;
    const at = seconds();
    const key: EstateIssuanceKey = proposal.type === undefined ? 'member'
      : isIssuanceKey(proposal.type) && (proposal.type as string) !== 'member' ? proposal.type : refuse('membership_connection_invalid');
    const t = types[key] ?? refuse('membership_type_not_issued');
    const custody = key === 'member' && proposal.receipt === undefined ? custodyOf(proposal.custody) : null;
    const receipt = key === 'member' || proposal.custody !== undefined ? null
      : key === 'reserved' ? (isReservedReceipt(proposal.receipt) ? proposal.receipt : null) : key === 'name' ? nameOf(proposal.receipt) : receiptOf(proposal.receipt);
    const evidence: IssuanceEvidence = custody ? { kind: 'custody-session', custody }
      : !receipt ? refuse('membership_connection_invalid')
      : key === 'reserved' ? { kind: 'reserved-session', receipt } : key === 'name' ? { kind: 'name-ownership', receipt } : { kind: 'mailbox-challenge', receipt };
    if (typeof member !== 'string' || !/^0x(?!0{40}$)[0-9a-f]{40}$/.test(member) || member === owner || !hash(operation) ||
        !Number.isSafeInteger(observedAt) || !Number.isSafeInteger(expiresAt) || observedAt > at || expiresAt <= at ||
        (key === 'reserved' ? expiresAt !== observedAt + 300 : at - observedAt > 30 || expiresAt - observedAt > 300)) refuse('membership_connection_invalid');
    options.begin?.(key);
    // Keyed by (type, member). The member row's pointer is the key it always had: `delivery:member:<member>`.
    const connection: MembershipConnection = { estate: pins.estate, chainId: pins.chainId, member, operation, observedAt, expiresAt };
    // Authenticate even a retry before disclosing whether a reserved credential exists.
    // Do not put the reserved address or its proof in an unencrypted record name.
    const check = () => quiet(t.accept(structuredClone(connection), structuredClone(evidence)));
    const early = key === 'reserved' ? check() : undefined;
    if (early && await early !== true) refuse('membership_not_accepted');
    const pointer = base + key + ':' + (key === 'reserved' ? digest({ issuer, member, key }) : member);
    const row = await vault.readStored(owner, pointer);
    if (row?.deleted) refuse('membership_delivery_invalid');
    const current = row ? await load((row.data as { operation: Hex32 }).operation) : null;
    if (row && (!current || current.key !== key || current.d.connection.member !== member)) refuse('membership_delivery_invalid');
    if (current && usable(current.d)) {
      const young = seconds() - current.d.connection.observedAt < OPEN_JOIN_YOUNG_SECONDS;
      // Signed moments ago and not delivered: the request that signed it is delivering it now (its `record` is still
      // running). Delivering it here too made both slower, and the one that lost the last write answered "pending".
      if (current.d.signed) return young && !current.d.confirmed ? follow(current, OPEN_SIGNED_DELIVERY_TRIES) : deliver(current);
      // Opened moments ago and not signed yet: another request is signing it now (the request made at sign-in, or
      // the other half of a race). This one waits for that signature and goes on from the record, instead of asking
      // for a second signature over the same document (spec 466 L7). Older than that, the first request has stopped,
      // and this one is handed the connection to sign.
      if (young) return follow(current);
      return { state: 'open', connection: current.d.connection, slots: current.d.slots };
    }
    // This request writes these two records if it goes through: their data keys are asked for now (spec 466 L51).
    vault.keyAhead?.(owner, base + operation);
    vault.keyAhead?.(owner, pointer);
    // The reads of the reservation run beside the acceptance. Nothing is claimed until the row's rule has said yes and
    // this operation is known to be unused.
    const accepting = early ?? check();
    const held = quiet(load(operation));
    const cleared = quiet(Promise.all([accepting, held]).then(([yes, used]) => { if (yes !== true || used) refuse('membership_not_accepted'); }));
    const reserving = quiet(acts.reserve(operation, t.policyDigest, cleared));
    if (await accepting !== true) {
      // A "no" that only waits for the chain is said apart (spec 466 L6). A failed read here is a refusal.
      if (t.notYet && await t.notYet(structuredClone(connection), structuredClone(evidence)).catch(() => false) === true)
        return { state: 'not_yet', reason: 'custody_not_final' };
      refuse('membership_not_accepted');
    }
    if (await held) refuse('membership_operation_reused');
    let slots: Slots;
    try { slots = await reserving; }
    catch (e) {
      if (e instanceof Error && e.message === HEAD_NOT_FINAL) return { state: 'not_yet', reason: 'head_not_final' };
      throw e;
    }
    const d: MembershipDelivery = { type: 'EstateMembershipDeliveryV1', issuer, policyDigest: t.policyDigest, connection,
      ...(custody ? { custody } : { credentialType: key as OtherType, receipt: receipt! }), slots };
    await save(operation, -1, d);
    // The pointer moves last and only from the state that was read: two connections cannot both become current.
    try { await vault.writeGuarded(owner, pointer, { operation }, { expectRev: row?.rev ?? -1 }); }
    catch (e) {
      if (!(e instanceof VaultRevConflictError)) throw e;
      // TWO OPENS FOR ONE ROW (spec 466 L4). Another request moved the pointer first. That is not a refusal of this
      // person: the other request is issuing the same credential for them. This one joins it.
      return join(pointer, key, member);
    }
    return { state: 'open', connection, slots };
  }

  /**
   * The request that lost the pointer joins the one that won. It waits, a bounded time, for the winner's credential to
   * be signed and kept, then goes on from that record exactly as a retry would (`advance`). If the winner never signs
   * (it stopped), this request is handed the winner's connection and slots and signs them itself: the same document,
   * and the first signed copy is the one kept. What this request reserved is never used; a slot is never recycled.
   */
  async function join(pointer: string, key: EstateIssuanceKey, member: string): Promise<MembershipIssuanceReply> {
    const row = await vault.readStored(owner, pointer);
    const operation = row && !row.deleted ? (row.data as { operation?: unknown }).operation : null;
    if (!hash(operation)) refuse('membership_delivery_changed');
    const winner = await load(operation as Hex32);
    if (!winner || winner.key !== key || winner.d.connection.member !== member) refuse('membership_delivery_changed');
    return follow(winner!);
  }
  /** `join` from the winner's record as just read. */
  async function follow(found: NonNullable<Awaited<ReturnType<typeof load>>>, deliveryTries = OPEN_JOIN_DELIVERY_TRIES): Promise<MembershipIssuanceReply> {
    const { key } = found, operation = found.d.connection.operation;
    let winner: typeof found | null = found;
    for (let tries = 0, signed = 0; ; tries++) {
      if (tries) winner = await load(operation);
      if (!winner || winner.key !== key || !usable(winner.d)) refuse('membership_delivery_changed');
      // The winner is delivering it now. Doing the same work beside it only makes both slower, and one of the two
      // loses the last write (spec 466 L51). If it stopped, this request delivers.
      if (winner!.d.confirmed || (winner!.d.signed && signed++ >= deliveryTries)) return deliver(winner!);
      if (!winner!.d.signed && tries >= OPEN_JOIN_TRIES) return { state: 'open', connection: winner!.d.connection, slots: winner!.d.slots };
      await (options.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(OPEN_JOIN_WAIT_MS);
    }
  }

  /** Read for the independent approver: the connection and reservation as kept, only while they can still be used. */
  async function approval(operation: Hex32) {
    if (!hash(operation)) return null;
    const found = await load(operation);
    if (!found || found.d.signed || !usable(found.d)) return null;
    await recheckReserved(found);
    const { connection, custody, slots } = found.d;
    // `custody` is the member row's evidence, as this read always returned it; `evidence` is any row's.
    return { type: found.key, connection, ...(custody ? { custody } : {}), evidence: evidenceOf(found.d)!,
      reservation: { operation, issuer, policyDigest: found.t.policyDigest, slots }, credential: found.t.badge(connection, slots, evidenceOf(found.d)!) };
  }

  /** Keep the credential the runtime signed, if it is exactly the one these records require, then deliver it if it can be. */
  async function record(input: { operation: Hex32; credential: string }): Promise<MembershipIssuanceReply> {
    const { operation, credential } = input;
    if (!hash(operation) || typeof credential !== 'string' || credential.length > 16_384) refuse('membership_record_invalid');
    options.begin?.();
    // Written twice when all goes well: signed, then delivered.
    vault.keyAhead?.(owner, base + operation);
    vault.keyAhead?.(owner, base + operation);
    const found = (await load(operation)) ?? refuse('membership_delivery_missing');
    await recheckReserved(found);
    const parts = credential.split('.');
    const expected = found.t.badge(found.d.connection, found.d.slots, evidenceOf(found.d)!);
    if (parts.length !== 3 || digest(JSON.parse(new TextDecoder().decode(b64u(parts[1]!)))) !== digest(expected)) refuse('membership_credential_mismatch');
    if (found.d.signed) return deliver(found);
    {
      const key = await crypto.subtle.importKey('jwk', pins.publicKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64u(parts[2]!), new TextEncoder().encode(parts[0] + '.' + parts[1])))
        refuse('membership_credential_mismatch');
      const valid = found.t.interval(expected);
      const issuedAt = Number(valid?.from), until = Number(valid?.until);
      if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(until) || issuedAt !== found.d.connection.observedAt) refuse('membership_credential_mismatch');
      // The first signed copy is the one kept and delivered; a later signature over the same document changes nothing.
      const d = { ...found.d, signed: { credential, credentialDigest: digest(expected) as Hex32, issuedAt, until } };
      const saved = quiet(save(operation, found.rev, d));
      // The delivery's reads run beside this write; its own writes wait for it. The record is not read again: the
      // guarded write that succeeded stored exactly this, at the next revision.
      const reply = deliver({ ...found, d, rev: found.rev + 1 }, saved);
      await saved;
      return reply;
    }
  }

  /**
   * Deliver one issuance if it can be delivered now. Safe to repeat. It makes no public write and waits for none:
   *   1. the issuer's `ap.issuance.v1` record and the origin for the next scheduled act are written in the vault.
   *      If either write fails, nothing is delivered;
   *   2. the credential is delivered only against the latest CONFIRMED publication while that is still fresh, and
   *      only if its reserved slots read "valid" in the lists published for it (`acts.covers`).
   * A stale or missing confirmation, an act in progress, or a slot the published lists do not cover leaves it pending.
   */
  async function advance(operation: Hex32): Promise<MembershipIssuanceReply> {
    if (!hash(operation)) refuse('membership_record_invalid');
    const found = (await load(operation)) ?? refuse('membership_delivery_missing');
    await recheckReserved(found);
    return deliver(found);
  }
  /** `advance` from a record already read. `saved` is the write that stores it, when that is still in progress. */
  async function deliver({ d, rev, key }: NonNullable<Awaited<ReturnType<typeof load>>>, saved?: Promise<unknown>): Promise<MembershipIssuanceReply> {
    const operation = d.connection.operation;
    const signed = d.signed ?? refuse('membership_not_signed');
    const pending: MembershipIssuanceReply = { state: 'pending', operation };
    if (d.confirmed) return { state: 'delivered', operation, credential: signed.credential };
    try {
      const receipt = { type: 'ap.issuance.v1', digest: signed.credentialDigest, issuedAt: new Date(signed.issuedAt * 1000).toISOString(),
        policyDigest: d.policyDigest, credentialType: ESTATE_CREDENTIAL_TYPE_NAMES[key === 'reserved' ? 'member' : key].typeId, issuerKeyId: d.slots[0]!.list };
      const origin: CredentialStatusOrigin = { issuer, credentialDigest: signed.credentialDigest, policyDigest: d.policyDigest,
        issuanceDigest: digest(receipt) as Hex32, issuedAt: signed.issuedAt, slots: d.slots };
      // The private inventory write: the issued record, then the origin. It throws unless both are kept (or already
      // published) exactly as given. `covers` starts reading beside it and makes its last readings after it. Both are
      // waited for whatever the other says: a credential that stays pending has still been kept for the next act.
      const kept = quiet(acts.enqueue(operation, origin, { record: receipt, ...(saved ? { after: saved, fresh: true } : {}) }));
      const covering = quiet(acts.covers(signed.credentialDigest, d.slots, kept));
      await kept;
      const covered = await covering;
      await save(operation, rev, { ...d, confirmed: { receiptDigest: covered.receiptDigest, sequence: covered.sequence, at: seconds() } });
      return { state: 'delivered', operation, credential: signed.credential };
    } catch {
      // A failed private write, no fresh confirmed publication, an act in progress or a lost race: nothing is
      // delivered, and the next call starts again from the record.
      return pending;
    }
  }

  /**
   * The issuer vault's single-use ledger for mailbox receipts (`MailboxReceiptLedger`, estate-credential-types.ts).
   * One private record per receipt id, written once under compare-and-set and naming the one operation that spent
   * it. The same operation may ask again; any other is told no. It names no member and no address.
   */
  const receipts = {
    async claim(jti: string, operation: string, expiresAt: number): Promise<boolean> {
      if (typeof jti !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(jti) || !hash(operation) || !Number.isSafeInteger(expiresAt)) return false;
      const key = base + 'receipt:' + digest({ type: 'MailboxReceiptUseV1', jti });
      const held = async () => { const row = await vault.readStored(owner, key); return row && !row.deleted ? (row.data as { operation?: string }).operation === operation : row ? false : null; };
      // The unique insert is the claim. Only a receipt that is already recorded has to be read.
      try { await vault.writeGuarded(owner, key, { type: 'MailboxReceiptUseV1', operation, expiresAt }, { expectRev: -1 }); return true; }
      catch (e) { if (e instanceof VaultRevConflictError) return await held() === true; throw e; }
    },
  };

  return { open, approval, record, advance, receipts };
}

/** The private endpoint the estate runtime's caller reaches. One caller, three calls, references and one credential. */
export function membershipIssuanceEndpoint(service: ReturnType<typeof createMembershipIssuance>, callerSha256: string) {
  if (!/^[0-9a-f]{64}$/.test(callerSha256)) throw Error('invalid_membership_issuer');
  const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
  return async (request: Request): Promise<Response> => {
    try {
      const token = /^Bearer ([\w-]{43,128})$/.exec(request.headers.get('authorization') ?? '')?.[1];
      const path = new URL(request.url).pathname;
      if (request.method !== 'POST' || !token || ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h)) ||
          !/^application\/json(?:;|$)/.test(request.headers.get('content-type') ?? '')) throw Error();
      const seen = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
      let diff = 0;
      for (let i = 0; i < 32; i++) diff |= seen[i]! ^ parseInt(callerSha256.slice(i * 2, i * 2 + 2), 16);
      if (diff !== 0) throw Error();
      const text = await request.text();
      if (text.length > 20_000) throw Error();
      const body = JSON.parse(text) as Record<string, never>;
      const keys = Object.keys(body).sort().join();
      // Two closed shapes: the member row's proposal as it always was, or a named row with its receipt.
      if (path === '/v1/estate-membership/open' && (keys === 'custody,expiresAt,member,observedAt,operation' ||
          keys === 'expiresAt,member,observedAt,operation,receipt,type')) return Response.json(await service.open(body as never), { headers });
      if (path === '/v1/estate-membership/record' && keys === 'credential,operation') return Response.json(await service.record(body as never), { headers });
      if (path === '/v1/estate-membership/advance' && keys === 'operation') return Response.json(await service.advance(body.operation as never), { headers });
      throw Error();
    } catch (e) {
      // The caller learns only that it was refused. The operator's log says which check, when the check has a fixed word.
      const reason = e instanceof Error && /^[a-z_]{1,48}$/.test(e.message) ? e.message : 'unnamed';
      console.warn(JSON.stringify({ kind: 'membership_issue_refused', reason }));
      return Response.json({ error: 'membership_issue_refused' }, { status: 403, headers });
    }
  };
}
