// Home stores one person profile in the agent's impact-profile vault record.
// A deployed owner uses the ordinary Home session and interactions grant.
// Before deployment, the owner can approve this session's personal A2A
// profile operations. That path never reads or restores a regular bearer.

import type { Address } from '@agenticprimitives/types';
import { ensureCsrfToken, csrfHeaders } from './csrf';
import { SESSION_KEY } from './context/session';
import { readSsoCookie } from './lib/sso-cookie';
import {
  hydrateLocationFields,
  locationFieldFilled,
  locationFieldValue,
  persistLocationFields,
  type ProfileLocation,
} from './lib/profile-location';

export type { LocationPrecision, ProfileLocation } from './lib/profile-location';
export { formatLocation, normalizeLocation, projectLocationForShare } from './lib/profile-location';

/** The broker home-session token the InteractionsDO verifies (self-gated record ops). */
function homeBearer(): string {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    const t = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
    if (t) return t;
  } catch { /* fall through */ }
  return readSsoCookie()?.token ?? '';
}

export interface ImpactContactProfile {
  /** Display name — first/last let community apps render a friendly header like
   *  "Rich Pedersen" instead of the handle. Identity-level; the handle remains the
   *  canonical id. Held at Impact, re-used across every community app. */
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  /**
   * Structured location the person chose to share. Precision is country, state/province,
   * city, or street address. Apps granted this profile receive only that precision.
   * Private vault PII — never published as a public `approf:` facet.
   */
  location?: ProfileLocation;
  /** Legacy alias of `location.country`. Kept so existing grants and required=country still work. */
  country?: string;
  /** Legacy alias of `location.locality` when precision is city or address. */
  city?: string;
  /** For church / organization / network adopters or members — held at Impact because
   *  "the org you're part of" is a community-wide identity fact, not app-specific. */
  organizationName?: string;
  organizationCountry?: string;
  /** The person's profile photo: a small square JPEG as a data URL (≤ 256 px, made by `fileToAvatarDataUrl`).
   *  Held here, in the vault, so it follows the person to every device; the browser keeps only a cache of it
   *  (`lib/avatar-store.ts`). Not one of the shareable fields: no app receives it through a profile grant. */
  photo?: string;
  /** A line about the person, in their words (up to 300 characters) — what an app that shows their profile, such as
   *  the Seed Bible reader, shows under their name. Held with the rest of the profile so it is the same everywhere. */
  about?: string;
}

/** Where a `signed-release` document's commitment came from: the publisher's signed release, read over A2A.
 *  The work root covers the text alone, so the record also binds who published it and which release. */
export interface AttestationSource {
  kind: 'signed-release';
  /** The publisher's A2A interface the release was read from (found through its agent card). */
  endpoint: string;
  /** The publishing agent's address — the release owner whose signature the gateway verified. */
  publisher: string;
  handle: string;
  slug: string;
  version: number;
  contentCommitment: string;
  releaseId: string;
  /** Where the words came from, for the reader. */
  sourceUrl?: string;
}

export interface StoredAttestation {
  /** The content commitment: SHA-256 of canonical bytes (`inline-text`) or a signed release's work root (`signed-release`). */
  docHash: string;
  docId: string;
  signedAt: number;
  consentBoundTo: string;
  /** Present when the commitment is a signed release; absent for inline-text records (the WEA). */
  source?: AttestationSource;
}

export interface ImpactStoredProfile {
  v: 1;
  contact?: ImpactContactProfile;
  /** Community-wide attestations the member has signed at their home, re-used across
   *  relying apps, keyed by the document's storage key (`src/whitelabel/attestable-documents.ts`).
   *  `wea` — the WEA Statement of Faith — is the first and keeps its key; every faith-aligned
   *  community app gets the same attestation receipt. */
  attestations?: { wea?: StoredAttestation } & Record<string, StoredAttestation | undefined>;
}

export type ImpactContactScalarKey = Exclude<keyof ImpactContactProfile, 'location' | 'photo' | 'about'>;
export type ImpactProfileFieldKey = Exclude<keyof ImpactContactProfile, 'photo' | 'about'>;

export const SHAREABLE_PROFILE_KEYS: readonly ImpactProfileFieldKey[] = [
  'firstName', 'lastName', 'email', 'phone', 'location', 'country', 'city',
  'organizationName', 'organizationCountry',
];

export function hydrateContact(contact: ImpactContactProfile = {}): ImpactContactProfile {
  return hydrateLocationFields(contact);
}

export function persistContact(contact: ImpactContactProfile): ImpactContactProfile {
  return persistLocationFields(contact);
}

export function contactFieldFilled(contact: ImpactContactProfile, key: ImpactProfileFieldKey): boolean {
  if (key === 'location' || key === 'country' || key === 'city') return locationFieldFilled(contact, key);
  return Boolean((contact[key] ?? '').trim());
}

export function contactFieldValue(contact: ImpactContactProfile, key: ImpactProfileFieldKey): string {
  if (key === 'location' || key === 'country' || key === 'city') return locationFieldValue(contact, key);
  return (contact[key] ?? '').trim();
}

/** Raised when the member has no vault-key binding yet (must run the /vault-key ceremony first). */
export class VaultKeyUnauthorizedError extends Error {
  constructor() {
    super('vault_key_unauthorized');
    this.name = 'VaultKeyUnauthorizedError';
  }
}

/** Raised when the member's INTERACTIONS plane isn't enabled (no/stale grant on their InteractionsDO).
 *  DISTINCT from the vault key — the record lives on the DO, gated by the interactions grant, not the
 *  KEK. The UI enables that plane (silent on KMS/wallet homes) rather than mislabeling it "vault key". */
export class InteractionsNotEnabledError extends Error {
  constructor() {
    super('interactions_not_enabled');
    this.name = 'InteractionsNotEnabledError';
  }
}

export const PROFILE_FIELDS: { key: ImpactContactScalarKey; label: string; type: 'email' | 'tel' | 'text'; placeholder: string; help: string }[] = [
  { key: 'firstName',           label: 'First name',            type: 'text',  placeholder: 'Rich',                     help: 'Used to greet you across community apps.' },
  { key: 'lastName',            label: 'Last name',             type: 'text',  placeholder: 'Pedersen',                 help: 'Used together with your first name to render a friendly display name.' },
  { key: 'email',               label: 'Email',                 type: 'email', placeholder: 'you@example.com',          help: 'How community apps reach you. Shared on your terms.' },
  { key: 'phone',               label: 'Phone',                 type: 'tel',   placeholder: '+1 555 0100',              help: 'Optional. Shared only when you explicitly grant the scope.' },
  { key: 'organizationName',    label: 'Organization name',     type: 'text',  placeholder: 'Grace Community Church',    help: 'If you act on behalf of a church, organization, or network in the community.' },
  { key: 'organizationCountry', label: 'Organization country',  type: 'text',  placeholder: 'United States',            help: 'Where your organization is based.' },
];

// Existing deployed session. Keep its interaction checks and recovery
// signals separate from session-scoped access before deployment.
async function postProfile(path: 'get' | 'set', principal: Address, data?: ImpactStoredProfile): Promise<Record<string, unknown>> {
  await ensureCsrfToken();
  const session = homeBearer();
  if (!session) throw new Error(`profile ${path} failed: no home session`);
  const op = path === 'get' ? 'record.get' : 'record.put';
  const res = await fetch(`/a2a/interactions/${principal.toLowerCase()}/${op}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify({ session, recordType: 'impact-profile', ...(data !== undefined ? { record: data } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.error === 'vault_key_unauthorized') throw new VaultKeyUnauthorizedError();
  // 409 from the InteractionsDO = the person's interactions plane isn't enabled (no grant / stale grant,
  // both carry "interactions grant" in the message). The caller enables that plane, NOT the vault key.
  if (res.status === 409) throw new InteractionsNotEnabledError();
  if (!res.ok) throw new Error(`profile ${path} failed: ${String(body.error ?? res.status)}`);
  return body;
}

// ── Personal vault-records viewer (spec 315 Manage) ───────────────────────────────────────────────
// "See your personal vault records like we do for org." The person self-reads their OWN vault over
// the interactions grant (self-gated `record.get`). This is the SELF-READABLE set — it matches the
// InteractionsDO `CAPABILITY_RECORDS` whitelist, NOT the whole vault: the person's own list is
// whitelist-gated by design (unlike the org viewer, which lists everything through the stewardship
// delegation's record scope). Showing every vault record would need a server `record.list` op.
// `skills.data` — the person's CAPABILITY RECORD (capability claim credentials); record-type key is legacy.
export const PERSON_CAPABILITY_RECORDS = ['impact-profile', 'skills.data', 'home.manifest', 'control-events.data', 'security.credentials', 'security.channels'] as const;
export type PersonRecordType = (typeof PERSON_CAPABILITY_RECORDS)[number];

/** A record ref the person's vault list returns (spec 315 vault viewer). */
export interface PersonVaultRecordRef {
  record_type: string;
  updated_at: string;
}

/** List the person's OWN Home-managed vault record types (self-gated `record.list`). demo-mcp scope-filters
 *  to the interactions grant, so app-specific records (written under a DIFFERENT app's grant, e.g. a relying
 *  app's) never appear — least-privilege. Same fail-closed surface as the reads below. */
export async function listPersonRecords(principal: Address): Promise<PersonVaultRecordRef[]> {
  await ensureCsrfToken();
  const session = homeBearer();
  if (!session) throw new Error('record list failed: no home session');
  const res = await fetch(`/a2a/interactions/${principal.toLowerCase()}/record.list`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify({ session }),
  });
  const body = (await res.json().catch(() => ({}))) as { records?: Array<{ resource?: string; record_type?: string; updatedAt?: string; updated_at?: string }>; error?: string };
  if (body?.error === 'vault_key_unauthorized') throw new VaultKeyUnauthorizedError();
  if (res.status === 409) throw new InteractionsNotEnabledError();
  if (!res.ok) throw new Error(`record list failed: ${String(body.error ?? res.status)}`);
  return (body.records ?? []).map((r) => ({ record_type: r.resource ?? r.record_type ?? '', updated_at: r.updatedAt ?? r.updated_at ?? '' })).filter((r) => r.record_type);
}

/** Read one of the person's OWN records from their vault (self-gated `record.get`; reads are scope-gated at
 *  demo-mcp, not whitelisted). Same fail-closed surface: {@link VaultKeyUnauthorizedError} (activate the
 *  vault key) / {@link InteractionsNotEnabledError} (enable the interactions plane). `null` = no such record. */
export async function readPersonRecord(principal: Address, recordType: string): Promise<unknown> {
  await ensureCsrfToken();
  const session = homeBearer();
  if (!session) throw new Error(`record ${recordType} read failed: no home session`);
  const res = await fetch(`/a2a/interactions/${principal.toLowerCase()}/record.get`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify({ session, recordType }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.error === 'vault_key_unauthorized') throw new VaultKeyUnauthorizedError();
  if (res.status === 409) throw new InteractionsNotEnabledError();
  if (!res.ok) throw new Error(`record ${recordType} read failed: ${String(body.error ?? res.status)}`);
  return body.record ?? null;
}

/** Write one of the person's OWN Home-managed records (self-gated `record.put`; the runtime whitelists the record
 *  types it accepts — `PERSON_CAPABILITY_RECORDS` plus the person's own `agreement-acceptance:<releaseId>` records,
 *  which the Home withdraws by writing `withdrawnAt` into the same record). Same fail-closed surface as the reads. */
export async function writePersonRecord(principal: Address, recordType: string, record: unknown): Promise<void> {
  await ensureCsrfToken();
  const session = homeBearer();
  if (!session) throw new Error(`record ${recordType} write failed: no home session`);
  const res = await fetch(`/a2a/interactions/${principal.toLowerCase()}/record.put`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...csrfHeaders() },
    body: JSON.stringify({ session, recordType, record }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.error === 'vault_key_unauthorized') throw new VaultKeyUnauthorizedError();
  if (res.status === 409) throw new InteractionsNotEnabledError();
  if (!res.ok) throw new Error(`record ${recordType} write failed: ${String(body.error ?? res.status)}`);
}

/** Read the member's encrypted community profile from their vault. Returns an empty profile if the
 *  member has never saved one. Throws `VaultKeyUnauthorizedError` if they haven't activated their
 *  vault key (run the /vault-key ceremony) yet. */
export async function loadImpactProfile(addr: Address): Promise<ImpactStoredProfile> {
  const out = await postProfile('get', addr);
  const record = out.record as ImpactStoredProfile | null | undefined;
  if (record && record.v === 1) {
    return { ...record, contact: hydrateContact(record.contact ?? {}) };
  }
  return { v: 1 };
}

/** Seal the member's community profile into their vault under their own KEK. Throws
 *  `VaultKeyUnauthorizedError` if they haven't activated their vault key yet. */
export async function saveImpactProfile(addr: Address, profile: ImpactStoredProfile): Promise<void> {
  const next: ImpactStoredProfile = {
    ...profile,
    contact: profile.contact ? persistContact(profile.contact) : profile.contact,
  };
  const out = await postProfile('set', addr, next);
  if (out.ok !== true) throw new Error(`save failed: ${String(out.error ?? 'unknown')}`);
}

// Reserved sessions have a separate transport and optimistic concurrency.
// A failed read cannot start a new profile. The private adapter verifies the
// response against the exact operation, owner and revision on the request.
export async function loadReservedImpactProfile(addr: Address): Promise<{profile: ImpactStoredProfile; revision: number}> {
  const { personInteraction } = await import('./home/person-interactions');
  const result = await personInteraction(addr, 'record.get', { recordType: 'impact-profile' });
  const { revision, record } = result;
  if (result.ok !== true || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      (record === null) !== (revision === 0)) throw new Error('Could not confirm the profile version.');
  if (record === null) return { profile: { v: 1 }, revision: 0 };
  const { personProfile } = await import('@ap-home/shared/person-profile');
  const p = personProfile.parse(record);
  return { profile: { v: 1, contact: hydrateContact(p.contact ?? {}) }, revision };
}

export async function saveReservedImpactProfile(addr: Address, profile: ImpactStoredProfile, revision: number): Promise<number> {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Reload your profile before saving.');
  // Only the known contact fields travel on this path. Existing attestations
  // and unrelated fields remain in the vault when the owner edits a profile.
  const { personProfile } = await import('@ap-home/shared/person-profile');
  const record = personProfile.parse({ v: 1, contact: persistContact(profile.contact ?? {}) });
  const { personInteraction } = await import('./home/person-interactions');
  const result = await personInteraction(addr, 'record.put', { recordType: 'impact-profile', record, revision });
  if (result.ok !== true || result.revision !== revision + 1) throw new Error('Could not confirm the saved profile.');
  return revision + 1;
}

/** The largest photo the record takes. `fileToAvatarDataUrl` makes ~20–40 KB; this refuses anything that is
 *  clearly not one of those rather than letting a pasted original bloat every profile read. */
export const MAX_PHOTO_CHARS = 200_000;

/** Is this a photo the profile may hold: an inline JPEG/PNG/WebP data URL of a sane size. */
export function isProfilePhoto(v: unknown): v is string {
  return typeof v === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= MAX_PHOTO_CHARS;
}

/** Set (or, with null, remove) the person's profile photo. Reads the record fresh and changes only the photo,
 *  so nothing else in it — a field edited elsewhere a moment ago — is overwritten. */
export async function saveProfilePhoto(addr: Address, photo: string | null): Promise<void> {
  if (photo !== null && !isProfilePhoto(photo)) throw new Error('that image could not be used as a profile photo');
  const cur = await loadImpactProfile(addr);
  const contact: ImpactContactProfile = { ...(cur.contact ?? {}) };
  if (photo) contact.photo = photo;
  else delete contact.photo;
  await saveImpactProfile(addr, { ...cur, contact });
}

/** Seed vault-profile fields from a CONNECTION (metadata-tiers doctrine: a verified contact point is
 *  tier-1 PII — it belongs in the private vault, seeded automatically). FILL-ONLY-EMPTY: a value the
 *  member already saved is never overwritten. Best-effort with a short retry — the vault-key bind
 *  (`activateVault`, fired in parallel by the bootstrap flows) may still be landing when this runs. */
export async function seedImpactProfileFields(addr: Address, fields: Partial<ImpactContactProfile>): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const cur = await loadImpactProfile(addr);
      const contact: ImpactContactProfile = { ...(cur.contact ?? {}) };
      let changed = false;
      for (const [k, v] of Object.entries(fields)) {
        if (k === 'location' || typeof v !== 'string' || !v) continue;
        const key = k as ImpactContactScalarKey;
        if (!contact[key]) { contact[key] = v; changed = true; }
      }
      if (changed) await saveImpactProfile(addr, { ...cur, contact });
      return;
    } catch (e) {
      if (e instanceof VaultKeyUnauthorizedError) {
        await new Promise((r) => setTimeout(r, 2500)); // key bind racing us — retry
        continue;
      }
      console.warn('[profile-seed] connection data not seeded (edit it on /profile):', e);
      return;
    }
  }
  console.warn('[profile-seed] vault key never bound — connection data not seeded (edit it on /profile)');
}

/** The longest line about a person the profile keeps. */
export const MAX_ABOUT_CHARS = 300;
