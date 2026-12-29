// THE MEMBERSHIP CEREMONY at a person's own agent: read what is held, ask the estate for the credential on connect,
// keep it once it verifies, and hand it to the holder when they ask. Pure over its ports, so every refusal is tested
// without a vault, a chain or an issuer (index.ts binds the ports).
//
// The estate's issuer is a separate private service. This side sends it two references only — who the member is and an
// opaque operation — and gets back a signed credential or "not yet" (its status is still being published). It never
// builds, approves or signs a credential, and it keeps only one that passes the full verification here.
import { credentialDigestOf, type VcJwtFacetResolver } from '@agenticprimitives/verifiable-credentials';
import { issuerDidHost, parseEstateIssuer } from '@ap-home/shared/estate-issuer';
import type { EstateCredentialResults, MembershipAction, MembershipExport, MembershipView } from '@ap-home/shared/estate-membership';
import {
  ESTATE_MEMBERSHIP_RECORD, acceptMembership, createEstateCredentialVerifier, createMembershipVerifier, exportMembership, membershipView,
  type MembershipExpectation, type MembershipRecordV1,
} from './estate-membership.js';
import {
  ESTATE_CREDENTIAL_TYPES, estateEvidenceFor, isEstateCredentialTypeKey, isReceiptJws,
  type EstateIssuanceKey, type EstateCredentialTypeKey, type EstateCredentialTypeRow, type MembershipCustody,
} from './estate-credential-types.js';

export type { MembershipCustody } from './estate-credential-types.js';
export interface MembershipIssuer {
  /** The credential for this connection, or `pending` while the issuer's status is not publicly confirmed. Null = refused.
   *  `type` names a row of the estate's table and is absent for the member row, whose order is unchanged. Any other
   *  row's order carries that row's evidence too: for `email`, the mailbox challenge `receipt` (a compact JWS). */
  issue(order: { type?: EstateIssuanceKey; member: string; custody?: MembershipCustody; receipt?: string; chainId: number; operation: `0x${string}` }): Promise<{ credential: string } | { pending: true; signed?: true } | null>;
}

export interface MembershipHomePorts {
  estate: string;
  expected: MembershipExpectation;
  now(): number;
  verify: ReturnType<typeof createMembershipVerifier>;
  read(): Promise<MembershipRecordV1 | null>;
  write(next: MembershipRecordV1): Promise<void>;
  /** Absent on an estate whose issuer is not provisioned: nothing is asked, and nothing is held. */
  issuer?: MembershipIssuer;
  /** The credential the route verified custody with. The issuer's operator rechecks it on chain (the member rule). */
  custody?: MembershipCustody;
  /** The row of the estate's table these ports serve (its record, its verifier). The member row when absent. */
  row?: EstateCredentialTypeRow;
  /** The mailbox challenge receipt the request carried, for a row whose evidence it is. Relayed, never read here. */
  receipt?: string;
  /** Is this failure of `read` only "the person's vault is not ready for this Home yet" (a new person, moments after
   *  sign-in)? Then, and only then, the estate's issuance is begun without waiting for the vault (spec 466 L7). */
  vaultNotReady?(error: unknown): boolean;
  /** Keep a promise running after the reply (the Worker's `waitUntil`). Absent: nothing is begun early. */
  background?(work: Promise<unknown>): void;
  /** The request was made only to begin (`begin: true`): when the vault is not ready, answer after the estate's part has
   *  settled. A Worker keeps `waitUntil` work for at most 30 s after its reply, and an issuance can take longer than
   *  that; an open request has no such end. The answer itself is the same refusal. */
  hold?: boolean;
}

/** One operation per connection and type, the same on every retry; a new one only after a credential was kept (a
 *  renewal). The member row's digest is what it was before the table existed. */
export const membershipOperation = (estate: string, e: MembershipExpectation, generation: number, row: EstateCredentialTypeRow = ESTATE_CREDENTIAL_TYPES.member) =>
  credentialDigestOf({ type: 'EstateMembershipConnectionV1', estate, origin: e.homeOrigin,
    subject: `eip155:${e.chainId}:${e.member.toLowerCase()}`, generation,
    ...(row.key === 'member' ? {} : { credentialType: row.typeId }) }) as `0x${string}`;

export async function membershipAction(ports: MembershipHomePorts, command: unknown): Promise<MembershipView | MembershipExport> {
  const action = (command as MembershipAction | null)?.action;
  if (!command || typeof command !== 'object' || Object.keys(command).join() !== 'action' || !['status', 'connect', 'export'].includes(String(action)))
    throw new Error('invalid_action');
  const { estate, expected, verify } = ports;
  const row = ports.row ?? ESTATE_CREDENTIAL_TYPES.member;
  // The order a person with nothing held yet is issued from. Null when this is not a connect, or its evidence is missing.
  const first = action === 'connect' && ports.issuer && ports.custody && estateEvidenceFor(row, ports)
    ? row.key === 'member'
      ? { member: expected.member.toLowerCase(), custody: ports.custody, chainId: expected.chainId, operation: membershipOperation(estate, expected, 0, row) }
      : { type: row.key, member: expected.member.toLowerCase(), custody: ports.custody, receipt: ports.receipt, chainId: expected.chainId, operation: membershipOperation(estate, expected, 0, row) }
    : null;
  // A NEW AGENT'S FIRST REQUEST does not wait for her vault to answer before the estate's part starts (spec 466 L56):
  // that part never touches her vault, and at a birth the answer is "not ready" or "nothing held". It is the one
  // issuance either way. If she turns out to hold something, the answer is left alone and her own record decides.
  const begun = ports.hold && first ? ports.issuer!.issue(first) : undefined;
  begun?.catch(() => undefined);
  if (begun) ports.background?.(begun.then(() => undefined, () => undefined));
  let record: MembershipRecordV1 | null;
  try { record = await ports.read(); }
  catch (e) {
    // BEGUN AT SIGN-IN, BESIDE THE VAULT'S SETUP (spec 466 L7). A new person's vault is not ready for some seconds
    // after sign-in, and the estate's part of an issuance (custody at a final head, approval, evidence, signature,
    // the issuer's own records) does not touch her vault at all. So when the only thing wrong is that her vault is
    // not ready, the estate's part is begun now and left running; this request still fails exactly as before. The
    // request the Home makes once the vault is ready finds the issuance in flight or signed and goes on from it:
    // one issuance, one mechanism. Nothing is delivered, kept or shown by this.
    // A person who has no vault can hold nothing, so there is no kept credential this could be asked over; a person
    // whose credential the issuer already delivered is handed that same one again, never a second.
    if (first && ports.background && ports.vaultNotReady?.(e) === true) {
      const work = (begun ?? ports.issuer!.issue(first)).then(() => undefined, () => undefined);
      if (!begun) ports.background(work);
      if (ports.hold) await work;
    }
    throw e;
  }
  if (action === 'export') {
    const out = await exportMembership(record, estate, expected, verify, row);
    if (!out) throw new Error('not_exportable');
    return out;
  }
  const view = await membershipView(record, estate, expected, verify, row);
  if (action === 'status' || !ports.issuer || !ports.custody) {
    if (action === 'connect') console.warn(JSON.stringify({ kind: 'estate_connect_not_asked', type: row.key, issuer: !!ports.issuer, custody: !!ports.custody }));
    return view;
  }
  // Connect: ask only when nothing usable is held. A suspended or revoked membership is the estate's decision, and an
  // unknown standing is not a reason to ask for another credential.
  if (view.held && view.standing !== 'expired') return view;
  if (!view.held && view.standing) {
    console.warn(JSON.stringify({ kind: 'estate_connect_not_asked', type: row.key, standing: view.standing }));
    return view;
  }
  // A row is asked for only with its own evidence in hand. No mailbox receipt, no request for Email Verified.
  if (!estateEvidenceFor(row, ports)) return view;
  const operation = membershipOperation(estate, expected, (record?.revision ?? -1) + 1, row);
  const answer = begun && !record ? await begun : await ports.issuer.issue(row.key === 'member'
    ? { member: expected.member.toLowerCase(), custody: ports.custody, chainId: expected.chainId, operation }
    : { type: row.key, member: expected.member.toLowerCase(), custody: ports.custody, receipt: ports.receipt, chainId: expected.chainId, operation });
  if (!answer) return view;
  if ('pending' in answer) return { ...view, pending: true, ...(answer.signed ? { signed: true as const } : {}) };
  const next = await acceptMembership(record, estate, answer.credential, expected, verify, ports.now(), row);
  if (!next) return view;
  // Saved, and read for the page, side by side (spec 466 L22): the view is a check of this same record and says nothing
  // until the save is confirmed. Both are waited for, so no write is left running behind an answer.
  const [saved, shown] = await Promise.allSettled([ports.write(next), membershipView(next, estate, expected, verify, row)]);
  if (saved.status === 'rejected') throw saved.reason;
  if (shown.status === 'rejected') throw shown.reason;
  return shown.value;
}

/**
 * THE ROUTE'S COMMAND, for one type or several (`POST /session/estate-membership`).
 *
 *   { action }                         Estate Member only. The reply is one view (or one export), as it always was.
 *   { action, types: [...] }           One result per type asked: `{ results: { member: …, email: … } }`.
 *   { action: 'connect', types, receipt }   `receipt` is the mailbox challenge receipt the `email` row is issued from.
 *   The `name` row is asked for with no input: its evidence is the name the estate's registry has for the signed-in agent.
 *   { action: 'connect', types, begin: true }   The Home's request at the birth of an agent (spec 466 L7): the same
 *                                      connect, answered only after the estate's part has settled if the vault is not ready.
 *
 * Each type runs the one ceremony above over its own record and verifier (`portsFor`). A type the request did not
 * name is not read. An `export` that cannot be given is `{ error: 'not_exportable' }` for that type only.
 */
export async function estateCredentialActions(
  portsFor: (row: EstateCredentialTypeRow, receipt: string | undefined) => MembershipHomePorts, command: unknown,
  /** The types this Home's estate issues. A type it does not issue is no action here. */
  offered: readonly EstateCredentialTypeKey[] = ['member', 'email'],
): Promise<MembershipView | MembershipExport | EstateCredentialResults> {
  const c = command as { action?: unknown; types?: unknown; receipt?: unknown; begin?: unknown } | null;
  if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).some((k) => !['action', 'types', 'receipt', 'begin'].includes(k)) ||
      !['status', 'connect', 'export'].includes(String(c.action))) throw new Error('invalid_action');
  const { action, types, receipt, begin } = c;
  if (begin !== undefined && (begin !== true || action !== 'connect' || types === undefined)) throw new Error('invalid_action');
  if (types === undefined) {
    if (receipt !== undefined) throw new Error('invalid_action');
    return membershipAction(portsFor(ESTATE_CREDENTIAL_TYPES.member, undefined), { action });
  }
  if (!Array.isArray(types) || !types.length || types.length > offered.length ||
      !types.every((t) => isEstateCredentialTypeKey(t) && offered.includes(t)) || new Set(types).size !== types.length ||
      (receipt !== undefined && (action !== 'connect' || !isReceiptJws(receipt)))) throw new Error('invalid_action');
  // TOGETHER (spec 466 L4). Each type is its own record, its own issuance (its own approval, evidence and signature)
  // and its own vault write, and none reads another's: they run side by side, and the person waits for the slowest,
  // not for the sum. A failure in one does not stop another; the command fails only once every type has settled,
  // so no issuance is abandoned half way by its neighbour's error. Results are given in the order asked.
  const keys = types as EstateCredentialTypeKey[];
  const settled = await Promise.allSettled(keys.map(async (key) => {
    const ports = { ...portsFor(ESTATE_CREDENTIAL_TYPES[key], receipt as string | undefined), ...(begin ? { hold: true } : {}) };
    try { return await membershipAction(ports, { action }); }
    catch (e) {
      if (!(e instanceof Error && e.message === 'not_exportable')) throw e;
      return { error: 'not_exportable' as const };
    }
  }));
  const results: EstateCredentialResults['results'] = {};
  for (const [i, key] of keys.entries()) {
    const one = settled[i]!;
    if (one.status === 'rejected') throw one.reason;
    results[key] = one.value;
  }
  return { results };
}

/**
 * HOW A REQUEST READS THE HOLDER'S RECORDS (Ring 0 spec 466 §11.4 V4).
 *
 * A request that names EVERY row of the estate's table reads them in one vault call: the first row to read starts
 * it, and each row takes its own record from that one answer. A request that names fewer reads each named row's
 * record by itself: a type the request did not name is not read. The choice is made from the request, before any
 * read, and neither way is tried after the other.
 *
 * In the one answer each row keeps its own rule: `{ ok: true, data }` (data null when nothing is held yet),
 * `{ needsEnable: true }` when the person's grant does not carry that row's record (`renewal()` is thrown, as the
 * row's single read answers), and anything else is a failed read. Nothing is kept after the request.
 */
export function estateRecordReads(named: unknown, offered: readonly EstateCredentialTypeKey[], ports: {
  one(row: EstateCredentialTypeRow): Promise<MembershipRecordV1 | null>;
  all(): Promise<unknown>;
  renewal(): Error;
}): (row: EstateCredentialTypeRow) => Promise<MembershipRecordV1 | null> {
  const together = Array.isArray(named) && offered.every((key) => named.includes(key));
  if (!together) return (row) => ports.one(row);
  let reading: Promise<unknown> | undefined;
  return async (row) => {
    const records = await (reading ??= ports.all());
    const one = records && typeof records === 'object' && !Array.isArray(records) && Object.hasOwn(records, row.holderRecord)
      ? (records as Record<string, { ok?: unknown; data?: unknown; needsEnable?: unknown } | null>)[row.holderRecord] : null;
    if (one?.ok === false && one.needsEnable === true) throw ports.renewal();
    if (!one || one.ok !== true || one.data === undefined) throw new Error('vault_read_failed');
    return one.data as MembershipRecordV1 | null;
  };
}

// ── this deployment's ports ─────────────────────────────────────────────────────────────────────────────────────
export interface MembershipService { fetch(request: Request): Promise<Response> }
export interface MembershipEnv {
  ISSUER?: string;
  BROKER_ISS?: string;
  ESTATE_ID?: string;
  CHAIN_ID?: string;
  /** The estate's private issuer harness (a service binding, no public route) and this ceremony's own caller token. */
  ESTATE_MEMBERSHIP_ISSUER?: MembershipService;
  ESTATE_MEMBERSHIP_ISSUER_TOKEN?: string;
  ESTATE_NAME?: string;
  /** The private reader that answers whether the estate accredits its issuer for this type now. */
  ESTATE_MEMBERSHIP_TRUST?: MembershipService;
}

const post = async (service: MembershipService, url: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
  const r = await service.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' }));
  const text = await r.text();
  if (text.length > 20_000) throw new Error('membership_service_reply');
  return { status: r.status, data: text ? JSON.parse(text) as Record<string, unknown> : {} };
};

/** What this estate expects of a membership credential, from its own settings; null when it has no issuer. */
export function membershipExpectation(env: MembershipEnv, member: string): { estate: string; expected: MembershipExpectation } | null {
  const issuer = parseEstateIssuer(env.ISSUER);
  const homeOrigin = (env.BROKER_ISS ?? '').trim();
  const chainId = Number(env.CHAIN_ID);
  if (!issuer || !env.ESTATE_ID || !homeOrigin.startsWith('https://') || issuer.chainId !== chainId) return null;
  return { estate: env.ESTATE_ID, expected: {
    homeOrigin, chainId, member, issuerDid: `did:web:${issuerDidHost(homeOrigin)}:a:${issuer.agent.toLowerCase()}` } };
}

/** The verifier and the issuer over this deployment's bindings. `facets` and `statusList` come from the issuer's own
 *  publication path (issuer-publish.ts), so the holder checks exactly what the public is served. */
export function membershipServices(env: MembershipEnv, deps: {
  now(): number;
  resolveFacet: VcJwtFacetResolver;
  statusList(path: string): Promise<string>;
  /** The estate's issuance for a verified connection (estate-membership-issuer.ts); absent when not provisioned. */
  issuer?: MembershipIssuer;
}): { verify: ReturnType<typeof createMembershipVerifier>; verifyFor(row: EstateCredentialTypeRow): ReturnType<typeof createMembershipVerifier>; issuer?: MembershipIssuer } {
  const home = (env.BROKER_ISS ?? '').trim();
  const trust = env.ESTATE_MEMBERSHIP_TRUST;
  // One verifier per row of the estate's table, over the same facet resolver, status lists and trust reader.
  const verifyFor = (row: EstateCredentialTypeRow) => createEstateCredentialVerifier(row, {
    now: deps.now, resolveFacet: deps.resolveFacet,
    fetchStatusList: async (url) => {
      const at = new URL(url);
      if (at.origin !== home || !at.pathname.startsWith('/status/') || at.search || at.hash) throw new Error('not the estate’s status list');
      return deps.statusList(at.pathname.slice('/status/'.length));
    },
    // No reader, no answer: an unaccredited or unreadable issuer is never treated as accredited.
    accredited: async (q) => {
      if (!trust) return false;
      const { status, data } = await post(trust, 'https://estate-membership-trust.internal/accredited', q);
      return status === 200 && data.accredited === true && data.issuer === q.issuer && data.definitionDigest === q.definitionDigest;
    },
  });
  const verify = verifyFor(ESTATE_CREDENTIAL_TYPES.member);
  return deps.issuer ? { verify, verifyFor, issuer: deps.issuer } : { verify, verifyFor };
}

export { ESTATE_MEMBERSHIP_RECORD };
