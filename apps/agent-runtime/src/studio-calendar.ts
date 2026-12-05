import { subjectAskOf } from '@agenticprimitives/a2a';
import { CATALOG_RECORD } from './catalog-codec.js';
import type { StudioBinding, StudioOperation } from './studio-operations.js';

import { calendarTime, type CalendarTiming } from './studio-calendar-timing.js';

export const calendarCapability = 'wanderwell.get.studio.calendarworkspace';
export const studioProfileId = 'wanderwell-studio-provider-profile-v1';
export const studioProfileKey = 'content.artifact.' + studioProfileId;
export const studioLedgerKey = 'content.artifact.wanderwell-studio-operations-v1';
export const studioProfilePageSize = 12_000;
export const studioProfileLimit = 8 * studioProfilePageSize;
export const calendarRecordKeys = [CATALOG_RECORD, studioProfileKey, studioLedgerKey] as const;

/** This switch saves discovery work only. The standard server still authenticates and authorizes the request. */
export function isCalendarWorkspaceMessage(raw: string): boolean {
  if (!raw.includes(calendarCapability)) return false;
  try {
    const rpc = JSON.parse(raw);
    if (rpc?.jsonrpc !== '2.0' || rpc.method !== 'SendMessage' || !object(rpc.params?.message)) return false;
    const profile = subjectAskOf(rpc.params.message);
    return !!profile && !('errors' in profile) && profile.ask.request.capability === calendarCapability;
  } catch {
    return false;
  }
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function invalid(): never {
  throw Error('The private Studio profile and its Library metadata do not agree.');
}

// The Library's catalog is authoritative for visibility and revision. Legacy profiles may
// carry their bytes on the catalog entry. Only this fixed, tenant-bound file can be returned.
async function privateProfile(owner: string, catalog: unknown, artifact: unknown) {
  if (catalog !== null && !Array.isArray(catalog)) return invalid();
  const entries = (catalog ?? []).filter((e: unknown) => object(e) && e.id === studioProfileId);
  if (entries.length === 0 && artifact === null) return { version: 0, profileText: null };
  if (entries.length !== 1) return invalid();
  const entry = entries[0];
  const version = entry.version;
  if (
    entry.isFolder ||
    entry.accessPolicy !== 'private' ||
    entry.kind !== 'json-ld' ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1
  )
    return invalid();
  if (
    artifact !== null &&
    (!object(artifact) ||
      artifact.id !== studioProfileId ||
      artifact.version !== version ||
      artifact.kind !== entry.kind ||
      artifact.accessPolicy !== 'private')
  )
    return invalid();
  const source = artifact ?? entry;
  const encoded = source.bytesB64;
  if (
    typeof encoded !== 'string' ||
    !encoded.length ||
    encoded.length > 4 * studioProfileLimit ||
    (entry.bytesB64 !== undefined && entry.bytesB64 !== encoded)
  )
    return invalid();
  const bytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
  const commitments = [entry.contentCommitment, entry.commitment, source.commitment].filter(
    (x) => x !== undefined && x !== null,
  );
  if (commitments.length) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = '0x' + Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
    if (!commitments.every((value) => value === hash)) return invalid();
  }
  const profileText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!profileText.length || profileText.length > studioProfileLimit) return invalid();
  const doc = JSON.parse(profileText);
  if (
    doc?.['@id'] !== 'did:pkh:eip155:34348:' + owner + '#studio-profile' ||
    doc['@type'] !== 'https://example.org/wanderwell/ontology#ActivityProviderProfile'
  )
    return invalid();
  return { version, profileText };
}

/** Called under the addressed organization's writer lock, after its A2A door authenticates stewardship. */
export async function calendarWorkspace(
  input: StudioOperation,
  binding: StudioBinding | undefined,
  readBatch: (() => Promise<Response>) | undefined,
  timing?: CalendarTiming,
) {
  const owner = input.org;
  const deny = (code: string, message: string, status: number) => ({ owner, error: { code, message, status } });
  if (
    input.role !== 'steward' ||
    !/^0x[0-9a-f]{40}$/.test(owner) ||
    !/^0x[0-9a-f]{40}$/i.test(input.person ?? '') ||
    input.person!.toLowerCase() === owner ||
    input.args.business !== owner ||
    Object.keys(input.args).length !== 1
  )
    return deny('business_not_yours', 'Choose the organization you steward to read its calendar.', 403);
  if (!binding || !readBatch)
    return deny('studio_runtime_unavailable', 'This business cannot read its private Studio workspace.', 503);
  // The MCP vault omits out-of-scope keys and returns explicit null for a genuinely absent
  // record. Distinguish those cases before interpreting the Library or building a booking desk.
  let records: Record<string, unknown>;
  try {
    const { res, batch } = await calendarTime(timing, 'vaultBatchMs', async () => {
      const res = await readBatch();
      return { res, batch: await res.json() as unknown };
    });
    if (
      !res.ok ||
      !object(batch) ||
      batch.ok !== true ||
      typeof batch.owner !== 'string' ||
      batch.owner.toLowerCase() !== owner ||
      !object(batch.records)
    )
      throw Error('Unverified batch');
    records = batch.records;
    if (!calendarRecordKeys.every((key) => Object.hasOwn(records, key) && records[key] !== undefined))
      throw Error('Incomplete scope');
  } catch {
    return deny(
      'business_vault_unavailable',
      'The business vault could not verify all three calendar records.',
      503,
    );
  }
  let profile;
  try {
    profile = await privateProfile(owner, records[CATALOG_RECORD], records[studioProfileKey]);
  } catch {
    return deny('business_record_invalid', 'The business could not verify the private profile revision.', 409);
  }
  const record = records[studioLedgerKey];
  if (profile.profileText === null) {
    if (record !== null)
      return deny('business_record_invalid', 'The booking register has no matching business profile.', 409);
    return { owner, result: { ...profile, profileCharacterLimit: studioProfileLimit, desk: null } };
  }
  // The same reducer and projection as the existing private booking desk. Receipt digests,
  // internal attempt data, adjacent catalog entries and raw ledger documents stay in the business.
  const decision = await calendarTime(timing, 'projectionMs', () => binding.execute({
    ...input,
    capability: 'wanderwell.get.studio.desk',
    profileText: profile.profileText,
    record,
  }));
  if (!decision.ok)
    return {
      owner,
      error: decision.error ?? {
        code: 'business_record_invalid',
        message: 'The booking desk could not be verified.',
        status: 409,
      },
    };
  const desk = decision.result;
  const registerVersion = record === null ? 0 : object(record) ? record.version : undefined;
  if (
    decision.record ||
    !object(desk) ||
    !Number.isSafeInteger(desk.version) ||
    desk.version !== registerVersion ||
    !Array.isArray(desk.bookings) ||
    !Array.isArray(desk.signIns) ||
    (desk.closures !== undefined && !Array.isArray(desk.closures))
  )
    return deny('business_record_invalid', 'The business could not verify its calendar booking desk.', 409);
  return { owner, result: { ...profile, profileCharacterLimit: studioProfileLimit, desk } };
}
