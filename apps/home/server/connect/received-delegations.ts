// GET /connect/received-delegations  (spec 247)
//
// Person-session-authorized: the person presents their session id_token (Bearer,
// or ?id_token=). We resolve the person SA from `sub`, look up the orgs they
// govern and verify stewardship for each candidate before reading its private
// inbound grants. The steward view includes the organization's member grants.
import { importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, type FnContext } from '../_lib/server-broker';
import { isAllowedClientOrigin } from '../../src/lib/oidc-clients';
import { verifyStewardship } from '../_lib/verify-stewardship';
import type { IncomingDelegation } from '../_lib/verify-delegation';
import { legacyInboundGrant, recoverMembershipGrants } from '../lib/membership-grants';
import { interactionsBridgeConfigured } from '../lib/interactions-bridge';

function cors(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  return origin && isAllowedClientOrigin(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', vary: 'Origin' }
    : {};
}
function jsonCors(body: unknown, request: Request, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', ...cors(request) } });
}

export const onRequestOptions = async ({ request }: FnContext): Promise<Response> =>
  new Response(null, { status: 204, headers: cors(request) });

export const onRequestGet = async ({ request, env }: FnContext): Promise<Response> => {
  const url = new URL(request.url);
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('id_token') ?? '';
  if (!token) return jsonCors({ error: 'id_token required' }, request, 400);

  // The full incoming grant graph is an owner read. A query parameter cannot choose its audience.
  const homeAud = env.DEMO_SSO_AUD ?? 'demo-sso';
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(token, { keys, expectedAud: homeAud, expectedIss: ownIssuer(request, env) }, env);
  if (!v.ok) return jsonCors({ error: `invalid session token: ${v.reason}` }, request, 401);

  const person = (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
  if (!person) return jsonCors({ error: 'no person address in token sub' }, request, 401);

  // Spec 323 W1-tail. Relationships identify candidates. Only private membership records
  // carry the organization's copy of each member grant. Directory listings stay public.
  const { readRelationshipsDoc } = await import('../lib/relationships-doc');
  const doc = await readRelationshipsDoc(env, person, token);
  const configured = interactionsBridgeConfigured(env);
  if (configured && (!doc?.orgs || typeof doc.orgs !== 'object' || Array.isArray(doc.orgs))) {
    return jsonCors({ received: [], incomplete: true }, request);
  }
  // CANDIDATES ONLY. Both sources are the person's OWN writes (their vault doc, their `related:<person>:<org>` link), so
  // naming an organization there proves nothing: anyone signed in could write a steward link to any organization and
  // read its member roster here. Each candidate is kept only once its org→person STEWARDSHIP wire verifies on chain
  // (verifyStewardship: the org's ERC-1271 signature, the oversight shape, unrevoked) — the person cannot forge that.
  const candidates: Array<{ org: string; orgName: string; wires: unknown[] }> = [];
  const linkWire = async (org: string): Promise<unknown> => {
    const raw = await env.AUTH_CODES.get(`related:${person}:${org.toLowerCase()}`);
    return raw ? (JSON.parse(raw) as { stewardshipDelegation?: unknown }).stewardshipDelegation ?? null : null;
  };
  if (doc?.orgs) {
    for (const [org, e] of Object.entries(doc.orgs)) {
      if (e.relationship !== 'member') candidates.push({ org, orgName: e.orgName ?? '', wires: [...(Array.isArray(e.delegations) ? e.delegations : []), await linkWire(org)].filter(Boolean) });
    }
  } else {
    const orgIdx = JSON.parse((await env.AUTH_CODES.get(`related-idx:${person}`)) ?? '[]') as string[];
    for (const org of orgIdx) {
      const linkRaw = await env.AUTH_CODES.get(`related:${person}:${org}`);
      const link = linkRaw ? (JSON.parse(linkRaw) as { orgName?: string; relationship?: string; stewardshipDelegation?: unknown }) : null;
      if (link?.relationship !== 'member') candidates.push({ org, orgName: link?.orgName ?? '', wires: link?.stewardshipDelegation ? [link.stewardshipDelegation] : [] });
    }
  }
  const received: Array<Record<string, unknown>> = [];
  let incomplete = false;
  for (const candidate of candidates) {
    const org = candidate.org.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(org)) continue;
    let stewardship: IncomingDelegation | undefined;
    for (const w of candidate.wires) {
      if (await verifyStewardship(env, org, person, w as IncomingDelegation).catch(() => false)) {
        stewardship = w as IncomingDelegation;
        break;
      }
    }
    if (!stewardship) continue;
    const via = { viaOrg: org, viaOrgName: candidate.orgName };
    let covered = new Set<string>();
    if (configured) {
      try {
        const rebuilt = await recoverMembershipGrants(env, org, token, stewardship);
        covered = rebuilt.covered;
        incomplete ||= rebuilt.incomplete;
        for (const grant of rebuilt.grants) received.push({ ...grant, ...via });
      } catch {
        // An unavailable or denied record must never revive a stale grant from KV.
        incomplete = true;
        continue;
      }
    } else incomplete = true;
    // Preserve legacy rows (including broker grants) until migrated. Every membership key
    // shadows its cache entry even when the grant expired or the membership ended.
    let cached: unknown;
    try { cached = JSON.parse((await env.AUTH_CODES.get(`delegated-idx:${org}`)) ?? '[]'); }
    catch { incomplete = true; continue; }
    if (!Array.isArray(cached)) { incomplete = true; continue; }
    for (const row of cached) {
      if (!row || typeof row.orgAgent !== 'string') { incomplete = true; continue; }
      if (covered.has(String(row.orgAgent).toLowerCase())) continue;
      incomplete = true;
      const { orgAgent, orgName, displayName, role, kin, orgRole, delegation } = row;
      if (configured && !(await legacyInboundGrant(env, org, row))) continue;
      received.push({ orgAgent, orgName, displayName, role, kin, orgRole, ...(configured ? { delegation } : {}), ...via });
    }
  }
  return jsonCors({ received, ...(incomplete ? { incomplete: true } : {}) }, request);
};
