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
import { credentialDigestOf as digest, type CredentialStatusOrigin, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { issuerStatusResources, PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import type { createIssuerStatusActs } from './credential-status-acts.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

type Acts = ReturnType<typeof createIssuerStatusActs>;
type Slots = CredentialStatusOrigin['slots'];

export interface MembershipConnection { estate: string; chainId: number; member: string; operation: Hex32; observedAt: number; expiresAt: number }
/** The credential the member's session was proved by, as the chain names it: a custodian address or a passkey digest.
 *  Public on chain, so naming one proves nothing by itself; the member rule reads whether it custodies the member now. */
export type MemberCustody = { kind: 'eoa'; address: string } | { kind: 'passkey'; digest: string };
export interface MembershipDelivery {
  type: 'EstateMembershipDeliveryV1';
  issuer: string;
  policyDigest: Hex32;
  connection: MembershipConnection;
  /** Kept with the first observation, so the independent approver rechecks the same credential on chain. */
  custody: MemberCustody;
  slots: Slots;
  signed?: { credential: string; credentialDigest: Hex32; issuedAt: number; until: number };
  /** Delivered: the observer's receipt and the head sequence of the confirmed publication it was delivered against. */
  confirmed?: { receiptDigest: Hex32; sequence: number; at: number };
}
export type MembershipIssuanceReply =
  | { state: 'open'; connection: MembershipConnection; slots: Slots }
  | { state: 'pending'; operation: Hex32 }
  | { state: 'delivered'; operation: Hex32; credential: string };

export interface MembershipIssuanceOptions {
  /** `enqueue` is the private inventory write; `covers` reads the confirmed publication. Neither changes the head. */
  acts: Pick<Acts, 'reserve' | 'enqueue' | 'covers'>;
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded'>;
  /** Operator pins. `issuer` is the Connect agent's address; the chain is the estate's. */
  pins: { estate: string; chainId: number; issuer: string; policyDigest: Hex32; publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string } };
  now(): number; // ms
  /** The estate's member rule, read by the operator now: this credential custodies the member's agent on the
   *  estate's chain. The runtime's word alone is not acceptance. */
  acceptMember(connection: MembershipConnection, custody: MemberCustody): Promise<boolean>;
  /** The unsecured credential these records require: `membershipBadge` over the estate's pinned profile. The
   *  independent approver rebuilds the same one from the same records. */
  badge(connection: MembershipConnection, slots: Slots): Record<string, unknown>;
}

const refuse = (code: string): never => { throw Error(code); };
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const custodyOf = (v: unknown): MemberCustody | null => {
  const c = v as { kind?: unknown; address?: unknown; digest?: unknown } | null;
  if (!c || typeof c !== 'object' || Object.keys(c).length !== 2) return null;
  if (c.kind === 'eoa' && typeof c.address === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(c.address)) return { kind: 'eoa', address: c.address };
  if (c.kind === 'passkey' && hash(c.digest)) return { kind: 'passkey', digest: c.digest };
  return null;
};
const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export function createMembershipIssuance(options: MembershipIssuanceOptions) {
  const { acts, vault, now } = options;
  const pins = Object.freeze({ ...options.pins });
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(pins.estate) || !Number.isSafeInteger(pins.chainId) || pins.chainId < 1 ||
      !/^0x[0-9a-f]{40}$/.test(pins.issuer) || !hash(pins.policyDigest)) throw Error('invalid_membership_issuer');
  const owner = pins.issuer, issuer = 'eip155:' + pins.chainId + ':' + owner;
  const base = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'delivery:';
  const seconds = () => Math.floor(now() / 1000);

  async function load(operation: Hex32) {
    const row = await vault.readStored(owner, base + operation);
    if (!row) return null;
    const d = row.data as MembershipDelivery;
    if (row.deleted || d?.type !== 'EstateMembershipDeliveryV1' || d.issuer !== issuer || d.policyDigest !== pins.policyDigest ||
        d.connection?.operation !== operation) refuse('membership_delivery_invalid');
    return { d, rev: row.rev };
  }
  /** One step forward under compare-and-set. A lost race reads the winner; nothing is overwritten blindly. */
  async function save(operation: Hex32, rev: number, next: MembershipDelivery) {
    try { await vault.writeGuarded(owner, base + operation, next, { expectRev: rev }); return next; }
    catch (e) { if (e instanceof VaultRevConflictError) refuse('membership_delivery_changed'); throw e; }
  }
  const usable = (d: MembershipDelivery) => d.signed ? seconds() < d.signed.until : seconds() < d.connection.expiresAt;

  /**
   * Open (or rejoin) the member's one issuance in flight. The first observation of a connection is the one kept; a
   * retry gets the same operation, slots and times. A new operation replaces it only when the old one can no longer
   * produce a credential (its evidence aged out unsigned) or its credential has expired (a renewal).
   */
  async function open(proposal: { member: string; custody: MemberCustody; operation: Hex32; observedAt: number; expiresAt: number }): Promise<MembershipIssuanceReply> {
    const { member, operation, observedAt, expiresAt } = proposal;
    const at = seconds();
    const custody = custodyOf(proposal.custody) ?? refuse('membership_connection_invalid');
    if (!/^0x(?!0{40}$)[0-9a-f]{40}$/.test(String(member)) || member === owner || !hash(operation) ||
        !Number.isSafeInteger(observedAt) || !Number.isSafeInteger(expiresAt) || observedAt > at || at - observedAt > 30 ||
        expiresAt <= at || expiresAt - observedAt > 300) refuse('membership_connection_invalid');
    const pointer = base + 'member:' + member;
    const row = await vault.readStored(owner, pointer);
    if (row?.deleted) refuse('membership_delivery_invalid');
    const current = row ? await load((row.data as { operation: Hex32 }).operation) : null;
    if (row && !current) refuse('membership_delivery_invalid');
    if (current && usable(current.d)) return current.d.signed ? advance(current.d.connection.operation) :
      { state: 'open', connection: current.d.connection, slots: current.d.slots };
    const connection: MembershipConnection = { estate: pins.estate, chainId: pins.chainId, member, operation, observedAt, expiresAt };
    if (await options.acceptMember(structuredClone(connection), structuredClone(custody)) !== true) refuse('membership_not_accepted');
    if (await load(operation)) refuse('membership_operation_reused');
    const slots = await acts.reserve(operation, pins.policyDigest);
    const d: MembershipDelivery = { type: 'EstateMembershipDeliveryV1', issuer, policyDigest: pins.policyDigest, connection, custody, slots };
    await save(operation, -1, d);
    // The pointer moves last and only from the state that was read: two connections cannot both become current.
    try { await vault.writeGuarded(owner, pointer, { operation }, { expectRev: row?.rev ?? -1 }); }
    catch (e) { if (e instanceof VaultRevConflictError) refuse('membership_delivery_changed'); throw e; }
    return { state: 'open', connection, slots };
  }

  /** Read for the independent approver: the connection and reservation as kept, only while they can still be used. */
  async function approval(operation: Hex32) {
    if (!hash(operation)) return null;
    const found = await load(operation);
    if (!found || found.d.signed || !usable(found.d)) return null;
    const { connection, custody, slots } = found.d;
    return { connection, custody, reservation: { operation, issuer, policyDigest: pins.policyDigest, slots }, credential: options.badge(connection, slots) };
  }

  /** Keep the credential the runtime signed, if it is exactly the one these records require, then deliver it if it can be. */
  async function record(input: { operation: Hex32; credential: string }): Promise<MembershipIssuanceReply> {
    const { operation, credential } = input;
    if (!hash(operation) || typeof credential !== 'string' || credential.length > 16_384) refuse('membership_record_invalid');
    const found = (await load(operation)) ?? refuse('membership_delivery_missing');
    const parts = credential.split('.');
    const expected = options.badge(found.d.connection, found.d.slots);
    if (parts.length !== 3 || digest(JSON.parse(new TextDecoder().decode(b64u(parts[1]!)))) !== digest(expected)) refuse('membership_credential_mismatch');
    if (!found.d.signed) {
      const key = await crypto.subtle.importKey('jwk', pins.publicKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64u(parts[2]!), new TextEncoder().encode(parts[0] + '.' + parts[1])))
        refuse('membership_credential_mismatch');
      const issuedAt = Number(expected.nbf), until = Number(expected.exp);
      if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(until) || issuedAt !== found.d.connection.observedAt) refuse('membership_credential_mismatch');
      // The first signed copy is the one kept and delivered; a later signature over the same document changes nothing.
      await save(operation, found.rev, { ...found.d, signed: { credential, credentialDigest: digest(expected) as Hex32, issuedAt, until } });
    }
    return advance(operation);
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
    const { d, rev } = (await load(operation)) ?? refuse('membership_delivery_missing');
    const signed = d.signed ?? refuse('membership_not_signed');
    const pending: MembershipIssuanceReply = { state: 'pending', operation };
    if (d.confirmed) return { state: 'delivered', operation, credential: signed.credential };
    try {
      const { issued } = issuerStatusResources(signed.credentialDigest);
      const receipt = { type: 'ap.issuance.v1', digest: signed.credentialDigest, issuedAt: new Date(signed.issuedAt * 1000).toISOString(),
        policyDigest: pins.policyDigest, credentialType: 'urn:ap:EstateMembership', issuerKeyId: d.slots[0]!.list };
      try { await vault.writeGuarded(owner, issued, receipt, { expectRev: -1 }); }
      catch (e) { if (!(e instanceof VaultRevConflictError)) throw e; }
      const origin: CredentialStatusOrigin = { issuer, credentialDigest: signed.credentialDigest, policyDigest: pins.policyDigest,
        issuanceDigest: digest(receipt) as Hex32, issuedAt: signed.issuedAt, slots: d.slots };
      // The private inventory write. It throws unless the origin is kept (or already published) exactly as given.
      await acts.enqueue(operation, origin);
      const covered = await acts.covers(signed.credentialDigest, d.slots);
      await save(operation, rev, { ...d, confirmed: { receiptDigest: covered.receiptDigest, sequence: covered.sequence, at: seconds() } });
      return { state: 'delivered', operation, credential: signed.credential };
    } catch {
      // A failed private write, no fresh confirmed publication, an act in progress or a lost race: nothing is
      // delivered, and the next call starts again from the record.
      return pending;
    }
  }

  return { open, approval, record, advance };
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
      if (path === '/v1/estate-membership/open' && keys === 'custody,expiresAt,member,observedAt,operation') return Response.json(await service.open(body as never), { headers });
      if (path === '/v1/estate-membership/record' && keys === 'credential,operation') return Response.json(await service.record(body as never), { headers });
      if (path === '/v1/estate-membership/advance' && keys === 'operation') return Response.json(await service.advance(body.operation as never), { headers });
      throw Error();
    } catch {
      return Response.json({ error: 'membership_issue_refused' }, { status: 403, headers });
    }
  };
}
