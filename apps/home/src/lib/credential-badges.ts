// Badges — the verifiable credentials an agent HOLDS, read where they already live and shown as one list (person and
// organization alike). This module is the pure half: it turns a stored record into a badge and says what was checked.
// It never invents a credential and never upgrades one: a badge is "verified" only when its signature was checked in
// this read; otherwise it says it is held, and why that is all we claim.
//
// Three families, three homes, none copied (the vault is the record):
//   • `relationships.credential:<digest>` — a countersigned relationship (spec 410 §8), in the holder's vault. A badge
//     only when the holder is its SUBJECT (a member holds "member of X"); the organization's copy of the same credential
//     names a member of it, which is its roster, not its badge.
//   • `credential.anonymous:<digest>` — an anonymous, selectively disclosed credential (spec 444), in the holder's vault.
//     It is proved at a door with a zero-knowledge presentation; the claim VALUES are not shown here.
//   • W3C credentials in the holder's Library (`MyOrgWallet/Credentials`) — signature-checked by the reader that lists them.
// And one that is delivered rather than asked for:
//   • `credential.received:<hash>` — a credential about the holder that its own agent verified and kept
//     (`credential.receive`): a validator's confirmation of the organization's Secretary of State registration. It is
//     shown ON the registration badge it confirms (same registration number), or alone when that badge is not held.

import { ACCOUNT_EMAIL_HOLDER_RECORD } from '@ap-home/shared/account-email';
import { ESTATE_CREDENTIAL_TYPE_NAMES } from '@ap-home/shared/estate-credential-types';

export const RELATIONSHIP_CREDENTIAL_PREFIX = 'relationships.credential:' as const;
export const RELATIONSHIP_REVOCATION_PREFIX = 'relationships.revocation:' as const;
export const ANONYMOUS_CREDENTIAL_PREFIX = 'credential.anonymous:' as const;
export const RECEIVED_CREDENTIAL_PREFIX = 'credential.received:' as const;
const ORGANIZATION_RECEIPT_PREFIX = 'credential.received:organization:';
/** Records with a card of their own above this list. Only their own ceremony may read them, so this list never asks. */
const OWN_CARD_RECORDS: ReadonlySet<string> = new Set([ACCOUNT_EMAIL_HOLDER_RECORD, ESTATE_CREDENTIAL_TYPE_NAMES.name.holderRecord]);

/** A second party's confirmation of what a badge states. */
export interface BadgeValidation {
  validator: string;          // the validator's agent address
  validatorName: string;
  by: string;                 // the programme the validator acts for, e.g. "Salt Exchange"
  at?: string;
}

export type BadgeKind = 'relationship' | 'anonymous' | 'w3c' | 'account';
/** verified: signature checked in this read · held: in the vault, not re-checked here · revoked: a revocation is on record
 *  · unverified: a check ran and failed (the reason is on the badge). */
export type BadgeStatus = 'verified' | 'held' | 'revoked' | 'unverified' | 'stored';

export interface Badge {
  id: string;                 // the record type or library hash it came from — stable, never displayed as the title
  kind: BadgeKind;
  title: string;
  issuer?: string;            // an address when one is known (rendered through the name resolver)
  issuedAt?: string;
  claims?: string[];          // claim NAMES (an anonymous credential's values stay undisclosed)
  statement?: string;
  status: BadgeStatus;
  /** One sentence: what backs this badge, or why the check failed. */
  basis: string;
  /** The Secretary of State registration number a registration badge states, or a validation confirms. */
  registrationNumber?: string;
  /** Set on a registration badge a validator confirmed, and on a validation shown alone. */
  validation?: BadgeValidation;
}

/** Only the record families that can hold a credential — what the page asks the vault to read in full. */
export function isCredentialRecordType(recordType: string): boolean {
  return recordType.startsWith(RELATIONSHIP_CREDENTIAL_PREFIX) || recordType.startsWith(ANONYMOUS_CREDENTIAL_PREFIX)
    || (recordType.startsWith(RECEIVED_CREDENTIAL_PREFIX) && !recordType.startsWith(ORGANIZATION_RECEIPT_PREFIX) && !OWN_CARD_RECORDS.has(recordType));
}

/** Spec 470. A private listing identifies a record only. Never fetch its standing
 * opening or run the registration verifier against it, even for an unknown profile. */
export function organizationMembershipBadge(recordType: string): Badge | null {
  if (!recordType.startsWith(ORGANIZATION_RECEIPT_PREFIX) ||
      !/^(ap-account-v1|ap-sa-v1):0x(?!0{64}$)[a-f0-9]{64}$/.test(recordType.slice(ORGANIZATION_RECEIPT_PREFIX.length))) return null;
  return {
    id: recordType, kind: 'account', title: 'Organization membership record', status: 'stored',
    basis: 'This vault listing has not opened the credential or checked its issuer, signature or current standing.',
  };
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const KIND_TITLE: Record<string, (object: string) => string> = {
  'has-member': () => 'Member',
  'steward-of': () => 'Steward',
  'chartered-under': () => 'Chartered',
};

/** The revocations on record, by credential digest — from the listing's keys alone. */
export function revokedDigests(recordTypes: string[]): Set<string> {
  return new Set(recordTypes.filter((t) => t.startsWith(RELATIONSHIP_REVOCATION_PREFIX)).map((t) => t.slice(RELATIONSHIP_REVOCATION_PREFIX.length).toLowerCase()));
}

/** A countersigned relationship credential, as a badge of `holder` — or null when it is not the holder's badge. */
export function relationshipBadge(recordType: string, data: unknown, holder: string, revoked: Set<string>): Badge | null {
  const c = data as { type?: unknown; kind?: unknown; subject?: unknown; object?: unknown; issuedAt?: unknown } | null;
  if (!c || c.type !== 'ap.relationship-credential.v1' || typeof c.subject !== 'string' || typeof c.object !== 'string') return null;
  if (c.subject.toLowerCase() !== holder.toLowerCase()) return null;
  const digest = recordType.slice(RELATIONSHIP_CREDENTIAL_PREFIX.length).toLowerCase();
  const kind = String(c.kind);
  const title = (KIND_TITLE[kind] ?? (() => `Relationship (${kind})`))(c.object);
  const isRevoked = revoked.has(digest);
  return {
    id: recordType, kind: 'relationship', title, issuer: c.object,
    ...(typeof c.issuedAt === 'string' ? { issuedAt: c.issuedAt } : {}),
    status: isRevoked ? 'revoked' : 'held',
    basis: isRevoked
      ? 'Revoked — a revocation of this credential is on record.'
      : 'Countersigned: both agents signed the same credential. Its terms stay private; a verifier checks the two signatures.',
  };
}

/** The `iss` of a compact JWT, without verifying it (the caller says it was not verified). */
export function jwtIssuer(jwt: unknown): string | undefined {
  if (typeof jwt !== 'string') return undefined;
  const part = jwt.split('~')[0]!.split('.')[1];
  if (!part) return undefined;
  try {
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')));
    return typeof json?.iss === 'string' ? json.iss : undefined;
  } catch {
    return undefined;
  }
}

/** A CAIP-10 account (`eip155:<chain>:0x…`) or a bare address → the address; anything else is returned as given. */
export function accountAddress(account: string | undefined): string | undefined {
  if (!account) return undefined;
  const last = account.split(':').at(-1)!;
  return ADDR.test(last) ? last.toLowerCase() : account;
}

const titleCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** An anonymous (selective-disclosure) credential held in the vault, as a badge. */
export function anonymousBadge(recordType: string, data: unknown): Badge | null {
  const c = data as { type?: unknown; jwt?: unknown; claimSchema?: unknown; issuedAt?: unknown; issuerKeyId?: unknown } | null;
  if (!c || c.type !== 'ap.anonymous-credential.v1') return null;
  const claims = Array.isArray(c.claimSchema) ? c.claimSchema.filter((x): x is string => typeof x === 'string') : [];
  const primary = claims.includes('member') ? 'Membership' : claims[0] ? titleCase(claims[0]) : 'Credential';
  const issuer = accountAddress(jwtIssuer(c.jwt));
  return {
    id: recordType, kind: 'anonymous', title: `${primary} (private)`,
    ...(issuer ? { issuer } : {}),
    ...(typeof c.issuedAt === 'string' ? { issuedAt: c.issuedAt } : {}),
    ...(claims.length ? { claims } : {}),
    status: 'held',
    basis: 'Anonymous credential: proved at a door with a zero-knowledge presentation that reveals only what the door asks — never who you are.',
  };
}

/** One vault record → a badge of `holder`, or null when the record is not one. */
export function badgeFromVaultRecord(recordType: string, data: unknown, holder: string, revoked: Set<string>): Badge | null {
  if (recordType.startsWith(RELATIONSHIP_CREDENTIAL_PREFIX)) return relationshipBadge(recordType, data, holder, revoked);
  if (recordType.startsWith(ANONYMOUS_CREDENTIAL_PREFIX)) return anonymousBadge(recordType, data);
  return null;
}

/** `SocialAccountCredential` → `Social account`. */
export function humanCredentialType(type: string): string {
  const base = type.replace(/Credential$/, '') || type;
  const words = base.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return titleCase(words);
}

/** A W3C credential from the Library, already signature-checked by the reader that listed it. */
export function w3cBadge(input: {
  hash: string; type: string; platform?: string;
  document?: { issuer?: unknown; validFrom?: unknown; credentialSubject?: { statement?: unknown; claims?: unknown } };
}): Badge {
  const d = input.document;
  const claims = d?.credentialSubject?.claims && typeof d.credentialSubject.claims === 'object'
    ? Object.keys(d.credentialSubject.claims as Record<string, unknown>) : [];
  const statement = typeof d?.credentialSubject?.statement === 'string' && d.credentialSubject.statement.trim() ? d.credentialSubject.statement : undefined;
  const issuer = typeof d?.issuer === 'string' ? accountAddress(d.issuer) : undefined;
  const number = (d?.credentialSubject?.claims as Record<string, unknown> | undefined)?.registrationNumber;
  return {
    id: input.hash, kind: 'w3c',
    ...(input.type === 'StateRegistrationCredential' && typeof number === 'string' && number ? { registrationNumber: number } : {}),
    title: input.platform ? `${input.platform} account` : humanCredentialType(input.type),
    ...(issuer ? { issuer } : {}),
    ...(typeof d?.validFrom === 'string' ? { issuedAt: d.validFrom } : {}),
    ...(claims.length ? { claims } : {}),
    ...(statement ? { statement } : {}),
    status: 'verified',
    basis: 'W3C verifiable credential: the issuer\'s signature was checked against its Smart Agent when this page read it.',
  };
}

/** What a received validated registration states, once its issuer signature and subject were checked by the caller. */
export interface ValidatedRegistrationDraft { type: string; statement: string; validFrom: string; claims: Record<string, string> }

/** A validated registration the holder's own agent received, as a badge. `checked` is this read's verification of it:
 *  true when the issuer signature and subject held, or the reason they did not. */
export function receivedBadge(recordType: string, draft: ValidatedRegistrationDraft | null, checked: true | string, receivedAt?: string): Badge | null {
  if (!recordType.startsWith(RECEIVED_CREDENTIAL_PREFIX) || recordType.startsWith(ORGANIZATION_RECEIPT_PREFIX)) return null;
  if (checked !== true || !draft) {
    return { id: recordType, kind: 'w3c', title: 'Validated registration', status: 'unverified',
      basis: `Held, but the check failed: ${checked === true ? 'it could not be read' : checked}.` };
  }
  const c = draft.claims;
  const at = Number.isFinite(Date.parse(draft.validFrom)) ? draft.validFrom : receivedAt;
  return {
    id: recordType, kind: 'w3c', title: 'Validated registration', status: 'verified',
    ...(at ? { issuedAt: at } : {}),
    ...(draft.statement?.trim() ? { statement: draft.statement } : {}),
    ...(c.registrationNumber ? { registrationNumber: c.registrationNumber } : {}),
    validation: { validator: c.validator ?? '', validatorName: c.validatorName ?? '', by: c.validatedBy ?? '', ...(at ? { at } : {}) },
    basis: 'Validated registration: MyOrgWallet\'s signature and this organization as its subject were checked when this page read it. The validator checked the public register; the register cannot show who runs the organization.',
  };
}

/** Show each validation ON the registration badge it confirms (same registration number, both verified). A validation
 *  with no such badge stays its own badge; the newest validation wins when several confirm one registration. */
export function mergeValidations(badges: Badge[]): Badge[] {
  const isValidation = (b: Badge) => b.id.startsWith(RECEIVED_CREDENTIAL_PREFIX) && !!b.validation && b.status === 'verified';
  const validations = badges.filter(isValidation).sort((a, b) => (b.validation!.at ?? '').localeCompare(a.validation!.at ?? ''));
  const used = new Set<string>();
  const out = badges.map((b) => {
    if (isValidation(b) || b.status !== 'verified' || !b.registrationNumber) return b;
    const matches = validations.filter((v) => v.registrationNumber === b.registrationNumber);
    if (!matches.length) return b;
    for (const m of matches) used.add(m.id);
    return { ...b, validation: matches[0]!.validation! };
  });
  return out.filter((b) => !used.has(b.id));
}
