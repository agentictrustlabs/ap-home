// THE ROTATION CEREMONY — spec 410 §1.2 (THESIS-1). A person replaces this device's passkey and every standing wire
// she issued still validates afterwards, without any counterparty acting.
//
// Since the custody epoch (spec 408 §1.2), retiring a credential voids every approved-digest wire the account made
// and every wire the retired key signed. That is right after a compromise and unbearable after a new phone — unless
// the retirement and the re-approval are ONE transaction. This module is that transaction, and the list it is
// signed over:
//
//   1. THE REVIEWED LIST is computed, never typed: every live wire the person issued, from her agent's own audit
//      (`access.grants.audit` — the plane wires, apps, runtimes, friendships, the coach) and from the Home's `app-grants`
//      rows (the ask-as-me wires relying apps hold). Shown once, with what each permits; she may strike one.
//   2. APPROVED-DIGEST wires are re-approved as-is (`approveDigest` × N in the batch): same object, new epoch.
//   3. KEY-SIGNED wires are RE-ISSUED — same terms, same salt, the sentinel — their digests join the batch, and a
//      lineage record (`delegation.lineage:<hash>`) goes into her vault so the delegate can fetch the head.
//   4. A STRUCK wire is revoked on chain, never silently dropped.
//   5. The batch — add the new passkey → retire the old → approveDigest × N — is signed ONCE by the OLD credential,
//      its last act. Then prove the replacement, write lineage records and update `app-grants` rows.
//
// A RECOVERY is not this (§1.2 step 6): it re-approves nothing, and the person re-issues from the reviewed list as
// NEW grants. A custody-governed account rotates through the policy's `RotateCredential` under quorum, not here.
import type { Address, Hex } from '@agenticprimitives/types';
import { hashDelegation, reissueForRotation, lineageRecordType, wireSigning, type DelegationLineageV1, type LineageWire } from '@agenticprimitives/delegation';
import { CHAIN_ID, CONTRACTS } from '../lib/chain';
import { loadPasskey, storePasskey, clearPasskey, type DemoPasskey } from '../lib/passkey';
import { linkedPasskeyLogin, registerPasskeyCredentialRef, rotateCredential, rotationAvailability, readCustodyMode, readKeptModules, type KeptModules, type SignHash } from '../connect-client';
import { claimMovedPasskey } from './move';
import type { DelegationWire } from '../lib/delegation';
import { actWireWords } from '../lib/act-as-me';
import { auditGrants, type GrantRow } from './grants-harness';
import { ensureCsrfToken, csrfHeaders } from '../csrf';
import { readPersonRecord } from '../profile-store';

export interface ReviewedWire {
  /** The delegation hash — what the batch approves, what a strike revokes. */
  digest: Hex;
  kind: string;
  holder: string;
  holderName?: string;
  what: string;
  /** What the rotation does with it: re-approve as-is, or re-issue with a lineage record. */
  signed: 'approved-digest' | 'key';
  /** Present when the Home holds the wire itself (an `app-grants` row); a key-signed wire needs it to be re-issued. */
  wire?: DelegationWire;
  /** The `app-grants` client the wire belongs to, when it is one. */
  clientId?: string;
  /** Spec 397 §11 — an ACT wire of an app-grants row: its ref, so the row's wire (not the ask line) is re-pointed or struck. */
  wireRef?: Hex;
  /** Spec 410 §1.2 — a key-signed wire the AGENT holds in one of HER vault records (`friend:<sa>`, or a not-yet-moved `contact:<sa>`): read from that
   *  record so it can be re-issued here, and written back to it once the batch lands. */
  recordType?: string;
  source: string;
}

const toLineageWire = (w: DelegationWire): LineageWire => ({ delegator: w.delegator, delegate: w.delegate, authority: w.authority, caveats: w.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, ...(c.args ? { args: c.args } : {}) })), salt: String(w.salt), signature: w.signature });
const digestOf = (w: DelegationWire): Hex => hashDelegation({ ...w, salt: BigInt(String(w.salt)), caveats: w.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: (c.args ?? '0x') as Hex })) }, CHAIN_ID, CONTRACTS.delegationManager);

/** The reviewed list: every LIVE wire the person issued, from both stores, de-duplicated by digest. */
export async function reviewedList(input: { person: Address; session: { token: string } }): Promise<{ ok: true; wires: ReviewedWire[]; warnings: string[]; /** The "kept modules" section (spec 445, generation 4): what this rotation will re-affirm besides the wires. */ keptModules: KeptModules } | { ok: false; error: string }> {
  const warnings: string[] = [];
  const byDigest = new Map<string, ReviewedWire>();
  const audit = await auditGrants({ person: input.person, session: input.session });
  if (!audit.ok) return { ok: false, error: `the reviewed list could not be read from your agent: ${audit.error}` };
  for (const g of audit.audit.grants as Array<GrantRow & { signed?: 'approved-digest' | 'key' }>) {
    if (g.revoked) continue;
    if (g.signed !== 'approved-digest' && g.signed !== 'key') return { ok: false, error: 'Your agent could not identify how a grant was signed. Refresh the grants before replacing the passkey.' };
    byDigest.set(g.digest.toLowerCase(), { digest: g.digest as Hex, kind: g.kind, holder: g.holder, ...(g.holderName ? { holderName: g.holderName } : {}), what: g.what, signed: g.signed, source: g.source });
  }
  // Spec 410 §1.2 — KEY-SIGNED WIRES THE AGENT HOLDS in her own vault records (her friendship grant lives in her offer,
  // `friend:<sa>`; one not yet moved, in `contact:<sa>`): read the record so the wire is re-issued here, not re-authorized.
  for (const w of byDigest.values()) {
    if (w.signed !== 'key' || w.wire || !(w.source.startsWith('friend:') || w.source.startsWith('contact:'))) continue;
    try {
      const rec = (await readPersonRecord(input.person, w.source)) as { type?: string; delegation?: DelegationWire; status?: string } | null;
      if (rec && (rec.type === 'ap.friend-offer.v1' ? rec.status === 'standing' : rec.type === 'ap.contact.v1' && rec.status !== 'removed') && rec.delegation && digestOf(rec.delegation).toLowerCase() === w.digest.toLowerCase()) { w.wire = rec.delegation; w.recordType = w.source; }
    } catch { /* unreadable ⇒ the ceremony says so below, as before */ }
  }
  await ensureCsrfToken();
  const res = await fetch('/connect/app-grants', { headers: { authorization: `Bearer ${input.session.token}`, ...csrfHeaders() }, credentials: 'include' });
  const out = (await res.json().catch(() => ({}))) as { ok?: boolean; grants?: Array<{ clientId: string; appName?: string; template: string; delegate: string; delegation: DelegationWire; validUntil?: number | null; wires?: Array<{ capability: string; ref: Hex; wire: DelegationWire; requirement: { limits?: Record<string, unknown> }; validUntil?: number | null }> }> };
  if (!res.ok || !out.ok || !Array.isArray(out.grants)) return { ok: false, error: 'Could not list your connected apps. Try again before replacing the passkey.' };
  for (const row of out.grants) {
    if (row.validUntil && row.validUntil < Date.now()) continue;
    const digest = digestOf(row.delegation);
    const k = digest.toLowerCase();
    const prior = byDigest.get(k);
    byDigest.set(k, { ...(prior ?? {}), digest, kind: 'app', holder: row.delegate.toLowerCase(), holderName: row.appName ?? row.clientId, what: `${row.template} — asks your agent as you`, signed: wireSigning(row.delegation), wire: row.delegation, clientId: row.clientId, source: 'app-grants' });
    // Spec 397 §11 — a treasury has its own custody epoch. This operation replaces only the person's signer.
    for (const w of row.wires ?? []) {
      if (w.validUntil && w.validUntil < Date.now()) continue;
      if (w.wire.delegator.toLowerCase() !== input.person.toLowerCase()) continue;
      const wk = w.ref.toLowerCase();
      byDigest.set(wk, { ...(byDigest.get(wk) ?? {}), digest: w.ref, kind: 'app', holder: row.delegate.toLowerCase(), holderName: row.appName ?? row.clientId, what: `act-as-me — ${actWireWords(w)}`, signed: wireSigning(w.wire), wire: w.wire, clientId: row.clientId, wireRef: w.ref, source: 'app-grants' });
    }
  }
  // The reviewed list's second section: the executor modules and non-canonical delegation manager the rotation will
  // RE-AFFIRM under the new epoch. An unreadable list cannot be treated as an empty list.
  let keptModules: KeptModules;
  try { keptModules = await readKeptModules(input.person); }
  catch { return { ok: false, error: 'Could not verify the modules on this account. Review them before replacing the passkey.' }; }
  return { ok: true, wires: [...byDigest.values()], warnings, keptModules };
}

export interface RotationOutcome {
  txHash?: Hex;
  reapproved: number;
  reissued: number;
  struck: number;
  newCredentialIdDigest: Hex;
  /** Spec 410 §1.2 step 5 — set when the new passkey belongs to another Home: where to sign in now. */
  movedTo?: string;
  /** Things that landed on chain but whose bookkeeping failed — the person is told, never left guessing. */
  warnings: string[];
}

/**
 * Replace THIS DEVICE's passkey. `keep` names the digests the person kept from the reviewed list; every other live
 * wire is struck (revoked). `signHash` is the OLD credential's signer — the batch is its last act.
 */
export async function rotateThisDevicePasskey(input: {
  person: Address;
  session: { token: string };
  signHash: SignHash;
  wires: ReviewedWire[];
  keep: ReadonlySet<string>;
  /** The kept-modules section the person saw (from `reviewedList`); re-read from the account when omitted. */
  kept?: KeptModules;
  label: string;
  onStep?: (s: string) => void;
  onSession?: (token: string) => Promise<void>;
  /** Spec 410 §1.2 step 5 — A HOME-TO-HOME MOVE: the new key was registered at ANOTHER Home (its rpId), and arrives as
   *  a ticket (`move.ts`). The batch is the same — add → retire → re-approve, signed once here by the old credential —
   *  but no passkey is created on this device, none is linked to this Home, and this device's passkey is forgotten
   *  after the chain retires it. Never a recovery: nothing was lost; the other Home is trusted with a public key. */
  add?: { ref: { kind: 'passkey'; credentialIdDigest: Hex; x: bigint; y: bigint; rpIdHash: Hex }; home: string };
}): Promise<{ ok: true; outcome: RotationOutcome } | { ok: false; error: string }> {
  const step = input.onStep ?? (() => {});
  const avail = rotationAvailability();
  if (!avail.ok) return { ok: false, error: avail.reason };
  let mode: number;
  try { mode = await readCustodyMode(input.person, { requireVerified: true }); }
  catch { return { ok: false, error: 'Could not verify your custody policy. Try again before replacing the passkey.' }; }
  if (mode !== 0) return { ok: false, error: 'this home is custody-governed — its credentials rotate through the custody policy under your trustees\' quorum, not from this screen' };
  const old = loadPasskey();
  if (!old) return { ok: false, error: 'this device holds no passkey to replace' };

  const reviewed = new Set<string>();
  for (const w of input.wires) {
    const digest = w.digest.toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(digest) || reviewed.has(digest) ||
        (w.wire && (w.wire.delegator.toLowerCase() !== input.person.toLowerCase() || digestOf(w.wire).toLowerCase() !== digest))) {
      return { ok: false, error: 'Could not confirm the reviewed grants for this account. Refresh the list.' };
    }
    reviewed.add(digest);
  }
  if ([...input.keep].some(digest => !reviewed.has(digest))) return { ok: false, error: 'The grants changed. Review the list again.' };
  const kept = input.wires.filter((w) => input.keep.has(w.digest.toLowerCase()));
  const struck = input.wires.filter((w) => !input.keep.has(w.digest.toLowerCase()));
  // Key-signed wires the Home holds are re-issued; key-signed wires only the agent holds cannot be re-issued from
  // here. Leave these out of the approved digests and tell the person where to re-authorize them.
  const warnings: string[] = [];
  const reapprove: Hex[] = [];
  const lineages: DelegationLineageV1[] = [];
  const replacements: Array<{ clientId: string; wire: LineageWire; ref?: Hex; nextRef?: Hex }> = [];
  const recordReplacements: Array<{ recordType: string; wire: LineageWire; digest: Hex }> = [];
  for (const w of kept) {
    if (w.signed === 'key') {
      if (w.wire && w.clientId) {
        const r = reissueForRotation(toLineageWire(w.wire), CHAIN_ID, CONTRACTS.delegationManager);
        reapprove.push(r.digest);
        lineages.push(r.lineage);
        replacements.push({ clientId: w.clientId, wire: r.wire, ...(w.wireRef ? { ref: w.wireRef, nextRef: r.digest } : {}) });
      } else if (w.wire && w.recordType) {
        // A friendship wire from her own record: re-issued the same way, written back to the record after the batch.
        const r = reissueForRotation(toLineageWire(w.wire), CHAIN_ID, CONTRACTS.delegationManager);
        reapprove.push(r.digest);
        lineages.push(r.lineage);
        recordReplacements.push({ recordType: w.recordType, wire: r.wire, digest: r.digest });
      } else {
        warnings.push(`${w.holderName ?? w.holder} (${w.kind}) is a key-signed wire your agent holds — re-authorize it from its own screen after this rotation`);
      }
    } else {
      reapprove.push(w.digest);
    }
  }

  let fresh: { ref: { kind: 'passkey'; credentialIdDigest: Hex; x: bigint; y: bigint; rpIdHash: Hex }; passkey?: DemoPasskey };
  if (input.add) {
    if (input.add.ref.credentialIdDigest.toLowerCase() === old.credentialIdDigest.toLowerCase()) return { ok: false, error: 'the ticket names the passkey this device already holds' };
    fresh = { ref: input.add.ref };
  } else {
    step('Creating the new passkey on this device…');
    try { fresh = await registerPasskeyCredentialRef(input.label, { cache: false }); }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'the new passkey could not be created' }; }
  }

  const revoke = struck.filter((w) => w.wire).map((w) => w.wire!);
  step(`Confirm with your current passkey — one signature retires it, ${input.add ? `adds the passkey from ${input.add.home}, ` : ''}re-approves ${reapprove.length} wire${reapprove.length === 1 ? '' : 's'}${input.kept && (input.kept.modules.length || input.kept.delegationManager) ? ` and re-affirms ${input.kept.modules.length} kept module${input.kept.modules.length === 1 ? '' : 's'}${input.kept.delegationManager ? ' + your delegation manager' : ''}` : ''}${revoke.length ? ` and revokes ${revoke.length}` : ''}…`);
  const signWithCurrentKey: SignHash = digest => {
    if (loadPasskey()?.credentialIdDigest !== old.credentialIdDigest) throw new Error('The selected passkey changed. Review the replacement again.');
    return input.signHash(digest);
  };
  const res = await rotateCredential(input.person, signWithCurrentKey, { add: fresh.ref, retire: { kind: 'passkey', credentialIdDigest: old.credentialIdDigest }, reapprove, revoke, ...(input.kept ? { kept: input.kept } : {}) });
  if (!res.ok) return { ok: false, error: res.error }; // Registration did not change the selected key.

  // The chain has committed. Any unfinished local work is reported separately.
  const done = () => ({ ok: true as const, outcome: {
    ...(res.txHash ? { txHash: res.txHash } : {}), reapproved: reapprove.length - lineages.length,
    reissued: lineages.length, struck: struck.length, newCredentialIdDigest: fresh.ref.credentialIdDigest,
    ...(input.add ? { movedTo: input.add.home } : {}), warnings,
  } });
  let token = input.session.token;
  if (input.add) {
    // The new Home must perform the claim for its own RP. Bookkeeping here is
    // possible only if a separate, still-authorized credential owns the session.
    clearPasskey();
    warnings.push(`This device's passkey is retired. Sign in at ${input.add.home} with the passkey you created there.`);
  } else {
    // Retirement invalidated the original passkey session. Index the new credential
    // by verified on-chain membership, then prove possession on this same account.
    const expected = { agent: input.person, credentialIdDigest: fresh.ref.credentialIdDigest };
    step('Confirm the new passkey to sign in and update your grants…');
    try {
      storePasskey(fresh.passkey!);
      for (let i = 0; ; i++) {
        const claim = await claimMovedPasskey(expected.agent, expected.credentialIdDigest);
        if (claim.ok) break;
        if (!claim.notYet || i >= 3) throw new Error('Link pending');
        await new Promise(resolve => setTimeout(resolve, 2500));
      }
      const login = await linkedPasskeyLogin(expected);
      if (login.status !== 'issued' || login.agent.toLowerCase() !== input.person.toLowerCase()) throw new Error('Sign-in pending');
      token = login.token;
    } catch {
      warnings.push('The new passkey is active on chain. Sign in again with it or another current credential. Check the sign-in link and reconnect affected apps because grant records were not updated.');
      return done();
    }
    try { await input.onSession?.(token); }
    catch { warnings.push('Sign in again with the new passkey to refresh this page.'); }
  }

  try {
    step('Recording the re-issued wires…');
    await ensureCsrfToken();
    for (const l of lineages) {
      const r = await fetch(`/a2a/interactions/${input.person.toLowerCase()}/record.put`, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', ...csrfHeaders() }, body: JSON.stringify({ session: token, recordType: lineageRecordType(l.hash), record: l }) });
      if (!r.ok) warnings.push(`the lineage record for ${l.hash.slice(0, 12)}… could not be written — the delegate will be asked to re-authorize instead of refreshing`);
    }
    for (const rep of recordReplacements) {
      try {
        const rec = (await readPersonRecord(input.person, rep.recordType)) as { delegation?: DelegationWire; status?: string } | null;
        if (!rec?.delegation || digestOf(rec.delegation) !== rep.digest || rec.status === 'removed') {
          warnings.push(`The record for ${rep.recordType} changed or was unavailable. Review it before reconnecting.`);
          continue;
        }
        const next = { ...rec, delegation: rep.wire, grantDigest: rep.digest };
        const r = await fetch(`/a2a/interactions/${input.person.toLowerCase()}/record.put`, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', ...csrfHeaders() }, body: JSON.stringify({ session: token, recordType: rep.recordType, record: next }) });
        if (!r.ok) warnings.push(`the re-issued wire for ${rep.recordType} could not be written back to your record — your friend will be asked to refresh instead`);
      } catch (e) { warnings.push(`the re-issued wire for ${rep.recordType} could not be written back: ${e instanceof Error ? e.message : String(e)}`); }
    }
    for (const rep of replacements) {
      const r = await fetch('/connect/app-grants', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...csrfHeaders() }, body: JSON.stringify({ clientId: rep.clientId, delegation: rep.wire, ...(rep.ref ? { ref: rep.ref, nextRef: rep.nextRef } : {}) }) });
      if (!r.ok) warnings.push(`the app-grant row for ${rep.clientId} could not be re-pointed at the re-issued wire`);
    }
    // A digest alone does not provide the full delegation needed to record an explicit revocation.
    for (const w of struck) {
      if (!w.wire) warnings.push(`${w.holderName ?? w.holder} (${w.kind}) was excluded. Revoke it from your agent’s grants screen to record that choice on chain.`);
    }
    for (const w of struck.filter((x) => x.clientId)) {
      const r = await fetch('/connect/app-grants', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...csrfHeaders() }, body: JSON.stringify({ clientId: w.clientId, revoked: true, ...(w.wireRef ? { ref: w.wireRef } : {}) }) }).catch(() => null);
      if (!r?.ok) warnings.push(`the app-grant row for ${w.clientId} was struck on chain but could not be forgotten here`);
    }
  } catch {
    warnings.push('Passkey changed on chain. Check your grants and reconnect affected apps because some records could not be updated.');
  }
  return done();
}

export type { DemoPasskey };
