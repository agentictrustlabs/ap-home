// THE BROKER GRANT GATE on `/custody/oidc/bootstrap-org` (2026-11-18, security review).
//
// bootstrap-org deploys an organization and, in the same C_sub-signed batch, approveHash'es the org's outbound grants.
// When the caller sent `grantOrg` it also approved `org -> grantOrg` with the SAME shape as the site and stewardship
// grants, so the named address could act for the new organization. The Home now sends `grantOrg` only when the
// requesting app's curated registry entry lists it (`broker_grant_orgs`, apps/home/src/lib/broker-grant.ts), but this
// route is reached from the BROWSER (custody session + CSRF), so the Home's filter is not something the runtime can
// see or rely on. The runtime keeps its own allow-list:
//
//   BROKER_GRANT_ORGS = "0xabc…,0xdef…"   addresses a broker grant may name (comma list; unset or empty: none)
//
// A `grantOrg` outside it is REFUSED (no silent fallback, ADR-0013): the Home never sends one today (no registry entry
// lists a broker), so a refusal means a crafted call or a Home/runtime config drift, and either should be loud. A
// `grantOrg` equal to `delegate` mints nothing extra (the site grant already names it) and passes untouched.

export type BrokerGrantVerdict =
  | { ok: true; grantOrg: `0x${string}` | undefined }
  | { ok: false; error: 'grant_org_not_allowed' };

const isAddress = (s: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(s);

/** The addresses this deployment allows a broker grant to name, lower-cased. Malformed entries are dropped. */
export function brokerGrantOrgs(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(isAddress);
}

/** May this bootstrap-org request mint `org -> grantOrg`? `grantOrg` is assumed already shape-checked by the route. */
export function brokerGrantVerdict(
  allowRaw: string | undefined,
  grantOrg: string | undefined,
  delegate: string,
): BrokerGrantVerdict {
  if (!grantOrg) return { ok: true, grantOrg: undefined };
  if (grantOrg.toLowerCase() === delegate.toLowerCase()) return { ok: true, grantOrg: undefined };
  return brokerGrantOrgs(allowRaw).includes(grantOrg.toLowerCase())
    ? { ok: true, grantOrg: grantOrg as `0x${string}` }
    : { ok: false, error: 'grant_org_not_allowed' };
}
