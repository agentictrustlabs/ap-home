// AN ESTATE ISSUER'S NAMES — the pure half of ./estate-issuer.ts, with no package imports, so the build's key-vault
// ceremonies (scripts/estate-oneclick/kms.mts) and their tests load it without the credential packages.
import { estateVcFacetCredentialTypes } from './estate-credential-types';

/** The two suites an estate issuer holds a facet for — one P-256 key each (spec 461 §2.1: one suite per facet). */
export const ESTATE_ISSUER_SUITES = ['es256-vc-jose', 'es256-sd-jwt'] as const;
export type EstateIssuerSuite = (typeof ESTATE_ISSUER_SUITES)[number];

/** The agent role that issues: the estate's connect service agent (its interactions service agent). */
export const ESTATE_ISSUER_ROLE = 'connect' as const;

/** Connect can attest a local connection. Spec 462 reserves independent verification for an accredited service. vc+jwt binds by VC type: every
 *  row of the estate's credential type table (./estate-credential-types.ts), so a facet anchored once covers every
 *  type the estate issues. SD-JWT binds by `vct`, the badge ids (apps/home estate-services `BadgeId`). */
export const estateIssuerCredentialTypes = (homeOrigin: string | undefined): Record<EstateIssuerSuite, readonly string[]> => ({
  'es256-vc-jose': estateVcFacetCredentialTypes(homeOrigin),
  'es256-sd-jwt': ['demo-person', 'email-connected'],
});

const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;

/** The facet key id of one suite: `issuer-key:<vc-jose|sd-jwt>:<estate>-connect-1`. It is also the key service key's
 *  purpose (an ISSUING key's purpose starts `issuer-key:`, faithkms spec 444 W2) and the DID fragment (`#<keyId>`). */
export function estateIssuerKeyId(estate: string, suite: EstateIssuerSuite): string {
  if (!ID_RE.test(estate)) throw new Error(`"${estate}" is not an estate id`);
  return `issuer-key:${suite === 'es256-vc-jose' ? 'vc-jose' : 'sd-jwt'}:${estate}-${ESTATE_ISSUER_ROLE}-1`;
}

/** The key service key NAME of one suite (`<estate>-issuer-vc-jose`), what `operator status` lists it by. */
export function estateIssuerKeyName(estate: string, suite: EstateIssuerSuite): string {
  if (!ID_RE.test(estate)) throw new Error(`"${estate}" is not an estate id`);
  return `${estate}-issuer-${suite === 'es256-vc-jose' ? 'vc-jose' : 'sd-jwt'}`;
}

// ── status lists (§3.3) ─────────────────────────────────────────────────────────────────────────────────────────

/** The lists a facet publishes: Bitstring revocation + suspension for vc+jwt, one Token Status List for SD-JWT (D3). */
export type StatusPurpose = 'revocation' | 'suspension' | 'token';
export const STATUS_PURPOSES: Record<EstateIssuerSuite, readonly StatusPurpose[]> = {
  'es256-vc-jose': ['revocation', 'suspension'],
  'es256-sd-jwt': ['token'],
};

/** `https://<home>/status/<facetKeyId>/<purpose>/<n>` — the URL in every credential's status entry. */
export function statusListUrl(homeOrigin: string, keyId: string, purpose: StatusPurpose, n = 0): string {
  const o = new URL(homeOrigin);
  if (o.protocol !== 'https:' && o.hostname !== 'localhost') throw new Error('a Home is served over https');
  if (!/^issuer-key:[A-Za-z0-9_.:-]{1,190}$/.test(keyId)) throw new Error('not a facet key id');
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('a list number is a non-negative integer');
  return `${o.origin}/status/${encodeURIComponent(keyId)}/${purpose}/${n}`;
}

/** Parse a `/status/…` path back to its parts; null for anything else (the Home's and the runtime's routes). */
export function parseStatusPath(path: string): { keyId: string; purpose: StatusPurpose; n: number } | null {
  const m = /^\/status\/([^/]+)\/(revocation|suspension|token)\/(0|[1-9][0-9]{0,6})$/.exec(path);
  if (!m) return null;
  let keyId: string;
  try { keyId = decodeURIComponent(m[1]!); } catch { return null; }
  if (!/^issuer-key:[A-Za-z0-9_.:-]{1,190}$/.test(keyId)) return null;
  return { keyId, purpose: m[2] as StatusPurpose, n: Number(m[3]) };
}

/** S2: a list is valid at most 48 hours, and re-signed DAILY whether or not anything changed. */
export const STATUS_LIST_VALIDITY_MS = 48 * 60 * 60 * 1000;
export const STATUS_LIST_RESIGN_MS = 24 * 60 * 60 * 1000;

/** Is a cached list due for re-signing? Missing, signed a day ago or more, or within a day of expiring. Pure. */
export function statusListDue(cached: { validFrom: number; validUntil: number } | null, nowMs: number): boolean {
  if (!cached) return true;
  return nowMs - cached.validFrom >= STATUS_LIST_RESIGN_MS || cached.validUntil - nowMs < STATUS_LIST_RESIGN_MS;
}

/** The only empty projection permitted is the exact initial Core inventory.
 * Authentication, finality, inventory enumeration and replay still run. */
export function validIssuerInventory(
  head: { issuer:string; sequence:number; count:number; inventoryDigest:string },
  credentialStatusHead:(issuer:string,sequence:number,histories:[])=>{inventoryDigest:string},
) {
  const {issuer,sequence,count,inventoryDigest}=head;
  if (!Number.isSafeInteger(count) || count<0 || count>131072) return false;
  const empty=credentialStatusHead(issuer,sequence,[]).inventoryDigest;
  return count===0 ? sequence===1 && inventoryDigest===empty : inventoryDigest!==empty;
}
