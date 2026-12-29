// GET /connect/related-orgs?client_id=<id>  (spec 246 / ADR-0025)
//
// Person-session-authorized: the relying app presents the connected person's id_token
// (Authorization: Bearer, or ?id_token=). We verify it against the broker JWKS, pin the
// audience to the calling `client_id`, extract the person SA from the session `sub`, and
// return that person's related-agent links scoped to this client_id — from the private
// Connect-home vault (KV). person↔org never travels as public graph state.
import { createPublicClient, http, keccak256, toBytes, type Hex, type Address } from 'viem';
import { importJwks } from '@agenticprimitives/connect';
import { partnerPage, programSteward } from '../_lib/partner-roster';
import { getClient } from '../../src/lib/oidc-clients';
import { verifySession } from '../_lib/home-session';
import { buildCustodyDescriptor, relatedAgentWriteContentHash, hashRelatedAgentWriteChallenge, hashRelatedAgentWriteChallengeV3, checkRelatedAgentWriteChallengeVersion, type CustodyDescriptor } from '@agenticprimitives/related-agents';
import { AgentNamingClient } from '../../src/lib/rooted-naming';
import { appMayBear, verifyIdTokenForRelyingClient } from '../_lib/person-bearer';
import { getServer, resolveOrigin, ownIssuer, type FnContext } from '../_lib/server-broker';
import { isAllowedClientOrigin } from '../../src/lib/oidc-clients';
// Curated white-label entries AND member-registered ones (server/_lib/oidc-registry.ts).
import { resolveClient } from '../_lib/oidc-registry';
import { orgCommonNameFields, sanitizeOrgProfileProjection } from '../../src/lib/org-profile';
import { isMarkedMember, linkMaySteward, markMember, verifiedStewardship } from '../_lib/steward-record';
import { verifyOrgGrantToMember } from '../_lib/verify-stewardship';
import type { IncomingDelegation } from '../_lib/verify-delegation';
import { custodyChangeGuard } from '../_lib/custody-change';
import { sessionCustodies } from '../_lib/session-custody';
import { verifiedTreasuries } from '../_lib/verified-treasuries';

/** The `aud` of a JWT without verifying it (only used to pick which expectedAud to verify against). */
function unverifiedAud(token: string): string | null {
  try {
    const aud = JSON.parse(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/'))).aud;
    return typeof aud === 'string' ? aud : null;
  } catch {
    return null;
  }
}
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';
// (importJwks / verifyAgentSession / getServer / resolveOrigin are also used by the
//  spec-275 session-authorized POST branch below — same verifier as the GET.)

function cors(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  return origin && isAllowedClientOrigin(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', vary: 'Origin' }
    : {};
}
function jsonCors(body: unknown, request: Request, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...cors(request) } });
}

/**
 * Did the ORGANIZATION admit this person? True when one of the grants on the person's link is org → person and
 * verifies on chain as signed by the organization and unrevoked. The three fields are the ones a join stores an
 * organization-signed grant in: its member-access grant (/connect/org-membership), the invitation's site grant and
 * the invitation's record-covering wire (the workspace join). Fail-closed: an unreadable chain is "no".
 */
async function orgAdmitted(env: FnContext['env'], org: string, person: string, link: Record<string, unknown>): Promise<boolean> {
  for (const wire of [link.memberAccessDelegation, link.membershipDelegation, link.siteDelegation]) {
    if (!wire || typeof wire !== 'object') continue;
    if (await verifyOrgGrantToMember(env, org, person, wire as IncomingDelegation).catch(() => false)) return true;
  }
  return false;
}

export const onRequestOptions = async ({ request }: FnContext): Promise<Response> =>
  new Response(null, { status: 204, headers: cors(request) });

// A registered builder needs the organization identities for a picker. Delegation wires and vault
// reconciliation details must stay at Home. Keep this projection separate from the full roster permission.
export function governorPickerRows(orgs: Array<Record<string, unknown>>) {
  const kinds = new Set(['org', 'organization', 'team', 'circle', 'church', 'household']);
  return orgs.filter((r) => kinds.has(String(r.kind)) && (r.status === undefined || r.status === 'active') &&
    (r.relationship === 'member' || r.relationship === 'steward')).map((r) => ({
      orgAgent: r.orgAgent, orgName: r.orgName, kind: r.kind, relationship: r.relationship,
      ...(typeof r.displayName === 'string' ? { displayName: r.displayName } : {}),
    }));
}
export const onRequestGet = async ({ request, env }: FnContext): Promise<Response> => {
  const url = new URL(request.url);
  // `client_id` present → a RELYING app's scoped view (orgs it requested; token aud = client_id).
  // `client_id` absent  → the PERSON's OWN home view (ALL their orgs; token aud = the home aud).
  const clientId = url.searchParams.get('client_id');
  const picker = url.searchParams.get('view') === 'governing-organizations';
  if (picker && (url.searchParams.has('for') || url.searchParams.has('client_id')))
    return jsonCors({ error: 'The governor picker uses the connected person.' }, request, 400);
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('id_token') ?? '';
  if (!token) return jsonCors({ error: 'id_token required' }, request, 400);

  const iss = resolveOrigin(request, env);
  const homeAud = env.DEMO_SSO_AUD ?? 'demo-sso';
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const view = url.searchParams.get('view');
  // Use the same verified grants as Salt Exchange's program steward check. The wallet
  // receives just the decision for its own workspace, without access to anyone's wires.
  if (view === 'myorgwallet-admin') {
    const aud = unverifiedAud(token);
    if (!auth.startsWith('Bearer ') || aud !== 'myorgwallet' || !appMayBear(aud, 'myorgwallet-admin') ||
        CHAIN_ID !== 34348 || [...url.searchParams.keys()].some(k => k !== 'view'))
      return jsonCors({ error: 'Use your MyOrgWallet sign-in.' }, request, 403);
    const person = await verifyIdTokenForRelyingClient(env, token, keys, ownIssuer(request, env)).catch(() => null);
    if (!person) return jsonCors({ error: 'Sign in again.' }, request, 401);
    const { issuingWorkspace, orgIssuer } = await import('@ap-home/shared/myorgwallet-issuer');
    const admin = await programSteward(env, {
      workspace: issuingWorkspace, governor: orgIssuer, purpose: 'myorgwallet',
    }, person);
    const response = jsonCors({ person, admin }, request);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
  if (view === 'verified-treasuries') {
    const aud = unverifiedAud(token);
    if (!auth.startsWith('Bearer ') || !aud || !getClient(aud)?.verified_treasuries ||
        !appMayBear(aud, 'related-orgs') || CHAIN_ID !== 34348 ||
        [...url.searchParams.keys()].some(k => k !== 'view'))
      return jsonCors({ error: 'Use a registered treasury view with your own account.' }, request, 403);
    const person = (await verifyIdTokenForRelyingClient(env, token, keys, ownIssuer(request, env)).catch(() => null))?.toLowerCase();
    if (!person || !/^0x[0-9a-f]{40}$/.test(person)) return jsonCors({error:'Sign in again.'},request,401);
    try {
      const treasuries = await verifiedTreasuries(env,person);
      const response = jsonCors({ok:true,person,chainId:CHAIN_ID,treasuries},request);
      response.headers.set('cache-control','private, no-store');
      return response;
    } catch {
      return jsonCors({error:'Treasury verification unavailable.'},request,503);
    }
  }
  if (view === 'partner-roster' || view === 'partner-organizations') {
    const aud = unverifiedAud(token);
    const program = aud && getClient(aud)?.partnerProgram;
    if (!program || !appMayBear(aud!, 'related-orgs')) return jsonCors({ error: 'No partner program registered.' }, request, 403);
    const subject = await verifyIdTokenForRelyingClient(env, token, keys, ownIssuer(request, env));
    const person = subject?.match(/0x[0-9a-f]{40}$/i)?.[0].toLowerCase();
    if (!person) return jsonCors({ error: 'Sign in with your program account.' }, request, 401);
    const all = view === 'partner-roster';
    if (all && !await programSteward(env, program, person)) return jsonCors({ error: 'Only the program steward can read the partner roster.' }, request, 403);
    return jsonCors(await partnerPage(env, program, person, all, url.searchParams.get('cursor') || undefined), request);
  }
  let v = await verifySession(token, { keys, expectedAud: clientId ?? homeAud, expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  // Person's-own-view (no client_id): also accept a REGISTERED relying-app token (e.g.
  // skills-app), so an app can list the connected person's own orgs — same person, their
  // own links. Mirrors the /connect/channels relying-token fallback.
  if (!v.ok && !clientId) {
    const aud = unverifiedAud(token);
    if (aud && (await resolveClient(env, aud))) {
      // A relying app's bearer is an ID TOKEN (typ JWT), never an agent session — verifySession requires
      // `agent-session+jwt` since spec 445 ING-4 and refused every one of them (Field, Game Night: 401). Verify it as
      // what it is: our signature, our issuer, a registered client as audience.
      v = await verifySession(token, { keys, expectedAud: aud, expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
      // The app's own ID TOKEN only when its curated entry lists this route (`home_api_bearer`, person-bearer `appMayBear`).
      const sa = v.ok || !appMayBear(aud, picker ? 'governing-organizations' : 'related-orgs') ? null : await verifyIdTokenForRelyingClient(env, token, keys, ownIssuer(request, env));
      if (sa) v = { ok: true, session: { ...(v as { session?: object }).session, sub: sa } } as unknown as typeof v;
    }
  }
  if (!v.ok) return jsonCors({ error: `invalid session token: ${v.reason}` }, request, 401);

  const custodian = (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
  if (!custodian) return jsonCors({ error: 'no person address in token sub' }, request, 401);
  // `for=<address>` — THE LINKS OF A PERSONA OF THIS CUSTODIAN (owner, 2026-10-01: the trust graph centred on
  // jenna-alice must show what SHE stewards and belongs to, not alice's tree). Allowed only when the custodian's own
  // tree lists that agent as a person of theirs (`relationship: self`, the charter ceremony's record); any other
  // address is refused by name. The vault reconcile below is the session's own and is skipped for a persona view.
  const forRaw = (url.searchParams.get('for') ?? '').trim().toLowerCase();
  let person = custodian;
  if (forRaw) {
    if (clientId) return jsonCors({ error: 'for= is the person\'s own view, not a relying app\'s' }, request, 400);
    if (!/^0x[0-9a-f]{40}$/.test(forRaw)) return jsonCors({ error: 'for must be an agent address' }, request, 400);
    const raw = await env.AUTH_CODES.get(`related:${custodian}:${forRaw}`);
    const link = raw ? (JSON.parse(raw) as { kind?: string; relationship?: string; status?: string }) : null;
    if (!link || (link.kind ?? '').toLowerCase() !== 'person' || (link.relationship ?? '').toLowerCase() !== 'self') return jsonCors({ error: 'not a person of yours — your Home lists no person-class agent of yours at that address' }, request, 403);
    // The link is the caller's own say-so; the chain decides. Another person's tree is read only by a credential that
    // custodies that person (audit 2026-12-02 CR-5).
    if (!(await sessionCustodies(env, v.session, token, resolveOrigin(request, env), forRaw as Address))) {
      return jsonCors({ error: 'not a person of yours — your credential does not custody that agent', code: 'not_custodian' }, request, 403);
    }
    person = forRaw;
  }

  const idx = JSON.parse((await env.AUTH_CODES.get(`related-idx:${person}`)) ?? '[]') as string[];

  // spec 323 W1 — the vault doc (`relationships.data`, via the person's DO) is AUTHORITATIVE; this
  // KV is its projection. On the person's OWN home view (bearer aud = home), reconcile the
  // projection from the source: any org present in the vault doc but missing here gets a KV link
  // synthesized (self-heal — a second app's writes surface everywhere). Reconciling a projection
  // from its source is not a fallback mechanism (ADR-0013).
  if (!clientId && !forRaw) {
    // Reconcile from the authoritative vault doc when the token can read it. Best-effort:
    // a relying token may lack the vault-read scope — the KV projection below still serves.
    const { readRelationshipsDoc } = await import('../lib/relationships-doc');
    const doc = await readRelationshipsDoc(env, person, token).catch(() => null);
    for (const [org, entry] of Object.entries(doc?.orgs ?? {})) {
      if (idx.some((a) => a.toLowerCase() === org.toLowerCase())) continue;
      const wire = Array.isArray(entry.delegations) ? entry.delegations[0] ?? null : null;
      // The doc is the person's own, so its word cannot promote anybody: a person the server saw join this agent as a
      // member gets no stewardship slot from it, whatever the entry says (gcid #37).
      const mayHoldStewardship = !(await isMarkedMember(env.AUTH_CODES, person, org));
      await env.AUTH_CODES.put(`related:${person}:${org}`, JSON.stringify({
        orgAgent: org,
        orgName: entry.orgName ?? org,
        purpose: 'vault relationships.data reconcile',
        requestedBy: 'home-reconcile',
        siteDelegation: null,
        proofHash: null,
        // A persona's wire is stewardship-SHAPED (agent → custodian read), because that is the only
        // credential a second person agent of yours ever mints for you — so 'self' lands in the same slot.
        ...((entry.relationship === 'steward' || entry.relationship === 'self') && wire && mayHoldStewardship ? { stewardshipDelegation: wire } : {}),
        ...(entry.relationship === 'member' && wire ? { memberAccessDelegation: wire } : {}),
        // spec 323 W1-tail — faithful tree shape from the vault (kind/parent), not a flattened default.
        kind: entry.kind ?? 'org',
        parent: entry.parent ?? person,
        relationship: mayHoldStewardship ? entry.relationship : 'member',
        createdAt: Date.parse(entry.updatedAt) || Date.now(),
      }));
      idx.push(org);
    }
    if (Object.keys(doc?.orgs ?? {}).length > 0) {
      await env.AUTH_CODES.put(`related-idx:${person}`, JSON.stringify(idx));
    }
  }

  const orgs: Array<Record<string, unknown>> = [];
  // PERF (2026-10-02): the per-org KV reads ran SEQUENTIALLY (one round-trip each, ~93 for a busy account) and,
  // worse, an on-chain reverseResolve ran inside the loop and serialized — a handful of un-healed names made this
  // endpoint take 7–19s live. Prefetch every KV row at once, and move the on-chain name heal to a BOUNDED, parallel
  // pass after the loop (cap NAME_HEAL_PER_REQUEST) so a pathological account can no longer serialize the hot read.
  const rawById = new Map(await Promise.all(idx.map(async (o) => [o, await env.AUTH_CODES.get(`related:${person}:${o}`)] as const)));
  const NAME_HEAL_PER_REQUEST = 4;
  const toHeal: Array<{ org: string; agent: string; idx: number }> = [];
  for (const org of idx) {
    const raw = rawById.get(org);
    if (!raw) continue;
    const link = JSON.parse(raw) as {
      orgAgent: string; orgName: string; purpose: string; requestedBy: string;
      siteDelegation: unknown; proofHash: string | null; createdAt?: number;
      membershipDelegation?: unknown; stewardshipDelegation?: unknown; memberAccessDelegation?: unknown; operationalDelegation?: unknown;
      readGrantDelegation?: unknown;
    };
    if (clientId && link.requestedBy !== clientId) continue; // relying-app view is scoped
    const l = link as typeof link & { kind?: string; parent?: string; relationship?: string; status?: string; governor?: string; orgProfile?: unknown };
    // Name self-heal: a link written while the chain read lagged stored the ADDRESS as orgName (the
    // member's dropdowns then show 0x…). The link is a PROJECTION — reconcile it from the naming
    // service on read (ADR-0013-safe: reconciling a projection from its source, not a fallback).
    // Name self-heal is DEFERRED out of the hot path (see NAME_HEAL_PER_REQUEST above): note which need it; the
    // address stands in until a bounded parallel pass (below) resolves a few and writes them back for next time.
    if (!link.orgName || link.orgName.toLowerCase() === link.orgAgent.toLowerCase()) {
      toHeal.push({ org, agent: link.orgAgent, idx: orgs.length });
    }
    orgs.push({
      orgAgent: link.orgAgent,
      orgName: link.orgName,
      purpose: link.purpose,
      requestedBy: link.requestedBy,
      createdAt: link.createdAt ?? null,
      delegation: link.siteDelegation,
      proofHash: link.proofHash,
      // spec 246 person↔org read delegations: membership = person→org (org reads its
      // member); stewardship = org→person (person reads/oversees the org).
      membershipDelegation: link.membershipDelegation ?? null,
      // Never on a member's row (gcid #37): a relying app (Gather's listing write) and Home's own screens treat this
      // slot as "manages the organization". Marked members are cleared just below the loop.
      stewardshipDelegation: linkMaySteward(l) ? (link.stewardshipDelegation ?? null) : null,
      // The org → app-service-agent Operational Intent grant. Returned because the ceremony is the
      // only moment it is MINTED, and a credential that cannot be read back afterwards is one the
      // agent it was granted to can never present.
      operationalDelegation: link.operationalDelegation ?? null,
      // The org → app-workspace READ grant (whitelabel org_read_grant) — returned for the same
      // reason: the ceremony is the only moment it is minted, and a grant the workspace cannot
      // read back is one it can never present.
      readGrantDelegation: link.readGrantDelegation ?? null,
      // spec 321 W2 — member-access = org→member (the member reads the org's shareable info).
      memberAccessDelegation: link.memberAccessDelegation ?? null,
      // spec 275: the agent kind + its parent in the member's agent tree. Legacy org
      // links (no kind) default to a person-parented 'org' so the tree still renders.
      // Legacy links predate kind persistence — the purpose tag names what they are. Healed at
      // the read so every consumer (switcher, projections, relying apps) agrees at once. A stored
      // GENERIC 'org' with a specific field purpose is the same legacy artifact as a missing kind:
      // the link was minted before Home's kind union carried the purpose's kind, so the purpose
      // wins over the stale generic — never over a specific stored kind.
      kind:
        (l.kind && l.kind !== 'org' ? l.kind : undefined) ??
        (l.purpose === 'field-workspace' ? 'workspace' : l.purpose === 'field-team' ? 'team' : l.purpose === 'field-circle' ? 'circle' : l.purpose === 'field-church' ? 'church' : (l.kind ?? 'org')),
      parent: l.parent ?? person,
      // spec 318: 'member' = authority-only (channels + switcher visibility, NO custody). Legacy
      // records default to 'steward' — the pre-membership control semantics, preserved.
      relationship: l.relationship ?? 'steward',
      // The ORGANIZATION THAT GOVERNS a workspace (2026-10-02, `aporg:governedBy`), when the link was written with
      // one: a governed workspace hangs under it (`parent`) and its membership lives there. Omitted for a legacy
      // workspace and for every organization; absent means "the agent itself", as the runtime reads it.
      ...(l.governor ? { governor: l.governor } : {}),
      // spec 342 — the org's lifecycle status, PROJECTED from its `org.lifecycle` vault record (the
      // authority for it is the org's vault, not this KV). Omitted when never set: absent means
      // active, so a link that predates the feature reads as active without a migration.
      ...(l.status ? { status: l.status } : {}),
      // The organization's COMMON NAME (and website), PROJECTED from its `org.profile` vault record by the steward
      // who saved it (`lib/org-profile.ts`) — beside `orgName`, never instead of it: `orgName` is the naming-service
      // name, which people read as a website address. `displayName` is omitted when the link carries none or when
      // it only repeats `orgName` (the profile is seeded with that name at creation), so absent means "show orgName".
      // Read from the row already in hand — no vault read, no further KV get on this path.
      ...orgCommonNameFields(link.orgName, l.orgProfile),
    });
  }
  // gcid #37 — a person the server saw join an agent as a member presents no stewardship of it, whatever their own link
  // says. Only rows still carrying a grant are looked up (a steward's handful), in parallel.
  await Promise.all(orgs.map(async (o) => {
    if (o.stewardshipDelegation && (await isMarkedMember(env.AUTH_CODES, person, String(o.orgAgent)))) {
      o.stewardshipDelegation = null;
      o.relationship = 'member';
    }
  }));
  // Bounded, PARALLEL name heal: at most NAME_HEAL_PER_REQUEST on-chain reverseResolves per request, concurrent, so a
  // busy account's hot read never serializes them. The rest heal on later loads as the projection converges.
  if (toHeal.length > 0) {
    const naming = new AgentNamingClient({ rpcUrl: (env.RPC_URL || DEFAULT_RPC_URL), chainId: CHAIN_ID, registry: CONTRACTS.agentNameRegistry, universalResolver: CONTRACTS.agentNameUniversalResolver });
    await Promise.all(toHeal.slice(0, NAME_HEAL_PER_REQUEST).map(async (h) => {
      const healed = await naming.reverseResolve(h.agent as Address).catch(() => null);
      if (!healed) return;
      const o = orgs[h.idx];
      if (o) o.orgName = healed;
      const raw = rawById.get(h.org);
      if (raw) { try { await env.AUTH_CODES.put(`related:${person}:${h.org}`, JSON.stringify({ ...JSON.parse(raw), orgName: healed })); } catch { /* best-effort */ } }
    }));
  }

  // ── PRIVATE / LOCAL NAME — an agent with no PUBLIC name the viewer still knows by a local name ─────────────
  // A member of an org that never claimed a public name has a link whose `orgName` is the raw address (the public
  // reverseResolve above found nothing). The org's own name lives in its vault — readable by a member over member
  // access, and captured once into a rebuildable `org-localname:<agent>` projection (at org-create and by the
  // backfill). Fill it in here and MARK it local (`nameIsLocal`) so the surface can show "<name> *": a private
  // name the viewer holds, never a public registration. Only rows still showing the raw address are touched, so a
  // public name (healed above) always wins. Cheap KV gets, no vault read in this hot path.
  {
    // An EMPTY name is unnamed too: a name-later organization's link carries '' (no public name to heal to), not its address.
    const unnamed = orgs.filter((o) => !String(o.orgName ?? '').trim() || String(o.orgName ?? '').toLowerCase() === String(o.orgAgent).toLowerCase());
    if (unnamed.length > 0) {
      await Promise.all(unnamed.map(async (o) => {
        try {
          const raw = await env.AUTH_CODES.get(`org-localname:${String(o.orgAgent).toLowerCase()}`);
          if (!raw) return;
          const proj = JSON.parse(raw) as { name?: string; isLocal?: boolean };
          const name = String(proj.name ?? '').trim();
          if (!name || name.toLowerCase() === String(o.orgAgent).toLowerCase()) return;
          o.orgName = name;
          if (proj.isLocal !== false) o.nameIsLocal = true;
        } catch { /* a missing/malformed projection just leaves the address showing */ }
      }));
    }
  }
  // ── THE RECONCILE THIS FILE ALREADY PROMISED ──────────────────────────────────────────────────
  // The POST above writes new links through to the person's AUTHORITATIVE vault doc, and says links
  // minted without a person session "surface in the doc at the person's next reconcile-capable
  // ceremony". Nothing performed that ceremony, so the doc held only the links written since
  // write-through landed, while this KV projection held everything (25 links in the Home, 3 in the
  // record). Every consumer that correctly reads the RECORD — the Ask's private tier, standing, roster
  // reach — therefore read a near-empty tree and reported "no links" for a person with two dozen.
  //
  // This is that ceremony: the person's own home view, under their own session, mirrors anything the
  // projection has and the record lacks. Additive and idempotent — it writes entries, never removes
  // them, and the record stays the authority (ADR-0055). Not a read fallback (ADR-0013): the read
  // still has one answer; this is a WRITE that makes the record catch up with what the person already
  // authorized.
  const reconciled: { written: number; failed: Array<{ org: string; error: string }> } = { written: 0, failed: [] };
  if (!clientId && token && orgs.length) {
    try {
      const { readRelationshipsDoc, mergeRelationshipEntry } = await import('../lib/relationships-doc');
      const doc = await readRelationshipsDoc(env, person, token).catch(() => null);
      if (doc) {
        const have = new Set(Object.keys(doc.orgs ?? {}).map((k) => k.toLowerCase()));
        const missing = orgs.filter((o) => !have.has(String(o.orgAgent).toLowerCase()));
        // Bounded: a person with hundreds of links catches up over a few visits rather than turning one
        // page load into a hundred vault writes.
        for (const o of missing.slice(0, 30)) {
          const wire = o.stewardshipDelegation ?? o.membershipDelegation ?? null;
          const wrote = await mergeRelationshipEntry(env, person, token, {
            org: String(o.orgAgent),
            relationship: o.relationship === 'self' ? 'self' : o.relationship === 'member' ? 'member' : 'steward',
            ...(o.orgName ? { orgName: String(o.orgName) } : {}),
            ...(o.kind ? { kind: String(o.kind) } : {}),
            ...(o.parent ? { parent: String(o.parent) } : {}),
            ...(wire ? { delegations: [wire] } : {}),
          });
          // One entry's failure must not cost the person their home view — and it is SAID, never swallowed.
          if (wrote.ok) reconciled.written++; else reconciled.failed.push({ org: String(o.orgAgent), error: wrote.error });
        }
      }
    } catch { /* the view is the job here; the reconcile is opportunistic */ }
  }

  // ── Spec 424 §2.3 — THE GOVERNED WORKSPACE A MEMBER MAY ENTER ─────────────────────────────────
  // A member relates to the governing ORGANIZATION, never to the workspace agent (the hub doctrine,
  // `lib/workspace-governor.ts`): `org → { members, teams, workspace }`, `workspace → org`. So the workspace
  // never appears in her own links — yet she must be able to FIND it, and be handed the grant her field runtime
  // chains her org membership onto to read its content (§2.4 B). We synthesize it here as DISCOVERY ONLY
  // (ADR-0056 — resolution is not authority): for each org she is a member of, read the org's
  // `org-workspace:<org>` projection — the governed workspace + its workspace→org content grant, written at
  // workspace-create and by the 424 backfill. That projection is a REBUILDABLE serving-plane view of the org's
  // `workspace:<ws>` vault record + the workspace's `workspace.governor.governorRead` (ADR-0055); the grant it
  // carries is re-verified at the workspace vault by the field runtime, and nothing here authorizes a read.
  // Synthesized AFTER the reconcile above, so these resolution rows never enter the person's authoritative
  // relationships doc — a governed workspace is not one of her relationships, it is reached THROUGH one.
  try {
    // Every ORG-CLASS row the person holds is a candidate governor; its `org-workspace:<org>` projection (if any)
    // names the workspace it governs. The projection repairs BOTH views the governor relationship is otherwise
    // missing from: a STEWARD holds the workspace row but it is parented by the person, not the org, so it carries
    // no `governor` (the graph then draws it standalone); a MEMBER has no workspace row at all.
    const GOVERNOR_KINDS = new Set(['org', 'team', 'circle', 'church', 'household', 'organization']);
    const governorRows = orgs.filter((o) => GOVERNOR_KINDS.has(String(o.kind ?? 'org').toLowerCase()));
    if (governorRows.length > 0) {
      const byAgent = new Map(orgs.map((o) => [String(o.orgAgent).toLowerCase(), o]));
      const projections = await Promise.all(governorRows.map(async (o) => {
        const raw = await env.AUTH_CODES.get(`org-workspace:${String(o.orgAgent).toLowerCase()}`);
        return raw ? ({ governorRow: o, proj: JSON.parse(raw) as { workspace?: string; workspaceName?: string; governor?: string; grant?: unknown; createdAt?: number } }) : null;
      }));
      for (const hit of projections) {
        if (!hit) continue;
        const ws = String(hit.proj.workspace ?? '').toLowerCase();
        const gov = String(hit.proj.governor ?? '').toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(ws) || !/^0x[0-9a-f]{40}$/.test(gov)) continue;
        const existing = byAgent.get(ws);
        if (existing) {
          // The person already holds the workspace row (a steward): STAMP the governor so every reader — the
          // trust graph especially — knows it is governed, not standalone. Relationship/kind are left as held.
          if (!existing.governor) existing.governor = gov;
          continue;
        }
        // No workspace row — synthesize one ONLY for a MEMBER of the governor (resolution; §2.3). A steward who
        // simply lacks the row is not given a member row.
        if (String(hit.governorRow.relationship ?? 'steward').toLowerCase() !== 'member') continue;
        const row = {
          orgAgent: ws,
          orgName: hit.proj.workspaceName ?? '',
          purpose: 'field-workspace',
          requestedBy: clientId ?? '',
          createdAt: hit.proj.createdAt ?? null,
          kind: 'workspace',
          // She belongs to the GOVERNOR and reads the workspace THROUGH it — never a relationship to the ws agent.
          relationship: 'member',
          governor: gov,
          parent: gov,
          // The workspace→org CONTENT grant (§2.1/§2.4 B). Her field runtime chains her org membership onto this
          // to read the workspace's content; it is re-verified at the workspace vault, authorizing nothing here.
          readGrantDelegation: hit.proj.grant ?? null,
          // This row is a workspace she READS THROUGH the governor — not one she stewards, nor one she "joined".
          via: 'governed',
        };
        orgs.push(row);
        byAgent.set(ws, row);
      }
    }
  } catch { /* discovery is best-effort; a missing projection just means no synthesized/stamped workspace row */ }
  // Spec 428 — THE ORGANIZATION'S TEAMS, FOR ITS STEWARDS. A team keeps its records in its own vault; a steward of the
  // organization it belongs to, who is not on the team, held nothing to present there (circles read as pointers,
  // Progress as 0). Each team that granted its organization a CONTENT read (`team → org`, `org-teams:<org>`) is
  // synthesized for the org's STEWARDS as a `via:'governed'` row carrying that grant — discovery only (ADR-0056): the
  // team's vault re-verifies the grant, nothing here authorizes a read, and the row never enters her relationships.
  // Members of the organization are not given these rows (spec 428 D3).
  try {
    const stewarded = orgs.filter((o) => String(o.relationship ?? 'steward').toLowerCase() !== 'member' && (o as { via?: string }).via !== 'governed');
    if (stewarded.length > 0) {
      const byAgent = new Map(orgs.map((o) => [String(o.orgAgent).toLowerCase(), o]));
      const projections = await Promise.all(stewarded.map(async (o) => {
        const raw = await env.AUTH_CODES.get(`org-teams:${String(o.orgAgent).toLowerCase()}`);
        return raw ? (JSON.parse(raw) as { governor?: string; teams?: Record<string, { teamName?: string; grant?: unknown; createdAt?: number }> }) : null;
      }));
      for (const proj of projections) {
        const gov = String(proj?.governor ?? '').toLowerCase();
        if (!proj || !/^0x[0-9a-f]{40}$/.test(gov)) continue;
        for (const [team, t] of Object.entries(proj.teams ?? {})) {
          if (!/^0x[0-9a-f]{40}$/.test(team) || !t.grant) continue;
          const held = byAgent.get(team);
          if (held) { if (!(held as { governor?: string }).governor) (held as { governor?: string }).governor = gov; continue; }
          const row = {
            orgAgent: team, orgName: t.teamName ?? '', purpose: 'field-team', requestedBy: clientId ?? '', createdAt: t.createdAt ?? null,
            kind: 'team', relationship: 'member', governor: gov, parent: gov,
            // The team→org CONTENT grant; the reader's field runtime presents it to the team's vault, which re-verifies it.
            readGrantDelegation: t.grant,
            via: 'governed',
          };
          orgs.push(row as never);
          byAgent.set(team, row as never);
        }
      }
    }
  } catch { /* best-effort discovery; a missing projection means no synthesized team rows */ }
  if (picker) {
    const response = jsonCors({ orgs: governorPickerRows(orgs) }, request);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
  return jsonCors({ orgs, ...(reconciled.written || reconciled.failed.length ? { vaultReconcile: reconciled } : {}) }, request);
};

// POST /connect/related-orgs  (spec 247) — register a person→org link the person
// already governs (e.g. demo-jp's operator orgs, created outside the Connect
// org-create ceremony). Authorized by CONTROL OF THE PERSON SA: the caller signs
// the fixed challenge `keccak256("related-orgs:write:<person>")` with a custodian
// of the person SA; we verify via ERC-1271. Writes the same KV the GET reads, so
// the link surfaces in /you's existing related-orgs query — no new data source.
export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as {
    person?: string; orgAgent?: string; orgName?: string; purpose?: string;
    requestedBy?: string; sig?: string; siteDelegation?: unknown; proofHash?: string | null;
    // spec 271 (W0a) — the recoverable custody descriptor for the org SA (private; salt + custody kind,
    // NO owner identifier). Persisted so an authenticated owner can later reconstruct the org's custodian.
    custody?: unknown;
    // spec 275 — managed-agent metadata: kind ∈ {person-treasury,org,org-treasury} and the
    // PARENT this agent hangs under in the member's tree (person SA, or an org SA the person controls).
    kind?: string;
    parent?: string;
    // spec 246 — person↔agent read delegations (stewardship = agent→parent so the parent can
    // read/oversee the agent's vault). Persisted so OrgDetail can read a home-created org's data.
    stewardshipDelegation?: unknown;
    membershipDelegation?: unknown;
    // steward (custody) vs member (authority-only) vs self. Defaults steward for legacy creator links.
    // External seeds (e.g. tracker demo) MUST send relationship:'member' for non-custodians.
    //
    // 'self' is the PERSONA case and it is not a third flavour of stewardship: the agent is ANOTHER
    // NAME FOR THE SAME HUMAN (a trail name, a part in a play), so there is nobody on the other side
    // of the relationship to steward. It is written down rather than inferred from `kind:'person'`
    // because a person could legitimately steward a person agent that is NOT them — a dependent's, an
    // estate's — and a tree that cannot tell those apart cannot say which agent is the person reading it.
    relationship?: 'steward' | 'member' | 'self';
    /** The ORGANIZATION that governs this workspace (2026-10-02, `aporg:governedBy`) — written by workspace-create,
     *  by a governed join, and by the migration. A projection of the pair of vault records; never authority. */
    governor?: string;
    /** Org-context display name the member shares (shown on the steward's roster / delegated-idx). */
    displayName?: string;
    /**
     * spec 342 — the org's lifecycle status, PROJECTED here so a roster can be filtered without one
     * vault read per row. The RECORD is `org.lifecycle` in the org's own vault, written over the
     * stewardship delegation; this field is its cache and carries no authority of its own.
     *
     * Rejected rather than coerced when unrecognised: a projection that can hold an arbitrary string
     * is one that can hide an organization by typo.
     */
    status?: string;
    /**
     * The organization's common name and website, PROJECTED onto the caller's own link from `org.profile` in the
     * org's vault so a relying app can be given them without a vault read (`lib/org-profile.ts`). Sent by the
     * steward's Home after the vault write succeeds; it is the record's cache and carries no authority of its own.
     * Bearer path only, caller must steward the organization. A profile with neither field REMOVES the projection
     * — a steward who clears the name must be able to make it stop appearing.
     */
    orgProfile?: unknown;
    // AUDIT NEW-RAG-2 — the ERC-1271 write path binds the signature to a one-shot nonce + short expiry.
    nonce?: string;
    expiry?: number;
    /**
     * Retire this link. Mirrors `relationships.merge`'s own `remove: true` on the authoritative doc.
     *
     * The KV here is a PROJECTION of that doc, and until now it could only ever GAIN rows: the GET
     * synthesizes a link for anything in the doc that KV lacks, and nothing removed one. So a person
     * who deleted an org from the authoritative record still saw it in every app that reads this
     * endpoint, permanently, with no route to fix it.
     *
     * EXPLICIT rather than inferred. The obvious alternative — have the GET prune whatever is absent
     * from the doc — would delete legitimate links the moment the doc read returned partial or empty,
     * which it does whenever the person's interactions plane is not enabled. A removal should happen
     * because somebody asked for it, not because a read came back thin.
     */
    remove?: boolean;
    /**
     * Spec 424 §2.3 — write the org→governed-workspace serving-plane projection (`org-workspace:<orgAgent>`): the
     * governed workspace + its workspace→org CONTENT grant (§2.4 B). The GET synthesizes this into an enterable
     * row for every member of the governing org, so a member can FIND the workspace and be handed the grant her
     * field runtime chains her org membership onto. REBUILDABLE from the org's `workspace:<ws>` vault record + the
     * workspace's `workspace.governor.governorRead` (ADR-0055), so losing it is a rebuild, never a bereavement.
     * Bearer path only — the person session must control the governor this projection keys on.
     */
    governedWorkspace?: { workspace?: string; workspaceName?: string; grant?: unknown };
    /** Spec 428 — write (or, with `grant: null`, drop) one team in the org→teams projection (`org-teams:<orgAgent>`): a
     *  team affiliated with the organization + its team→org CONTENT grant. Caller must STEWARD the organization. */
    governedTeam?: { team?: string; teamName?: string; grant?: unknown };
    /** The PRIVATE/LOCAL name of an agent that never claimed a public name (`org-localname:<orgAgent>`): a member
     *  who holds it then sees a name, not an address. Rebuildable from the owner's vault; bearer path, caller must
     *  steward the agent. `isLocal:false` marks that the agent IS publicly named (shown without the `*`). */
    orgLocalName?: { name?: string; isLocal?: boolean };
    /** The write-challenge version the signature was made over (spec 445 / COV-18): "v3" binds the chain; absent = "v2" (refused from 2026-12-10). */
    challengeVersion?: string;
  } | null;
  const person = (body?.person ?? '').toLowerCase();
  const org = (body?.orgAgent ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(person) || !/^0x[0-9a-f]{40}$/.test(org)) {
    return jsonCors({ error: 'person, orgAgent (0x…40) required' }, request, 400);
  }

  // Two explicit, caller-SELECTED auth methods (not a fallback chain — ADR-0013):
  //   • Bearer home-session token  → the person manages their OWN agent tree (spec 275).
  //   • `sig` (ERC-1271 over the   → an external custodian (e.g. demo-jp operator) registers
  //     fixed per-person challenge)   a person→org link it already governs (spec 247).
  const auth = request.headers.get('authorization') ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const sig = (body?.sig ?? '') as Hex;
  // The verified session of the bearer path, kept for the custody proof a `self` link needs below.
  let bearerSession: Parameters<typeof sessionCustodies>[1] | null = null;

  if (bearer) {
    // Home-session path: the token's `sub` IS the authority; it must equal `person`.
    const iss = resolveOrigin(request, env);
    const homeAud = env.DEMO_SSO_AUD ?? 'demo-sso';
    const { jwks } = await getServer(env);
    const keys = await importJwks(jwks);
    const v = await verifySession(bearer, { keys, expectedAud: homeAud, expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
    if (!v.ok) return jsonCors({ error: `invalid session token: ${v.reason}` }, request, 401);
    const sessionPerson = (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
    if (!sessionPerson || sessionPerson !== person) {
      return jsonCors({ error: 'session does not control this person' }, request, 401);
    }
    bearerSession = v.session;
    // spec 275 MAM-D6: an org-treasury's PARENT must be an org the person already controls
    // (present in their tree) — never an arbitrary address. Person-parented kinds are implicitly fine.
    const parent = (body?.parent ?? person).toLowerCase();
    if (parent !== person) {
      const ownIdx = JSON.parse((await env.AUTH_CODES.get(`related-idx:${person}`)) ?? '[]') as string[];
      if (!ownIdx.includes(parent)) {
        return jsonCors({ error: 'parent is not an agent you control' }, request, 401);
      }
    }
    // ── THE THREE WRITES BELOW CHANGE THE ORGANIZATION'S OWN RECORDS, SO THE ORGANIZATION'S SIDE IS CHECKED (gcid #60) ──
    // `org-teams:<org>`, `org-workspace:<org>` and `org-localname:<org>` are keyed by the organization and served
    // to OTHER people: its members, its stewards, anyone shown its name. They used to be gated on the caller's own
    // link saying "steward", and a person writes their own link through this very route. So any signed-in person
    // could replace or drop an organization's teams, its workspace row and its private name.
    // Now the caller's stewardship must VERIFY: the grant on their link is signed by the organization (ERC-1271),
    // has the oversight shape, and is unrevoked on chain (`verifiedStewardship`: the same check /connect/org-contact
    // and /connect/received-delegations make, and never from a member's link, gcid #37). A chain that cannot be read
    // is a refusal. Asked once per request, and only when one of the three is being written.
    let stewardVerdict: boolean | undefined;
    const stewardsOrg = async (): Promise<boolean> => (stewardVerdict ??= !!(await verifiedStewardship(env, person, org).catch(() => null)));
    // Spec 424 §2.3 — the org→governed-workspace projection. The person stewards the governor (`org`) it keys on
    // (they just created the pair, or they run the backfill under their session); the workspace→org content grant
    // rides in and is re-verified at the workspace vault by the field runtime — this write authorizes nothing.
    // Spec 428 — the org→teams projection: a team affiliated with the organization + its team→org content grant, so
    // the organization's stewards can read the team's content (re-verified at the team's vault; authorizes nothing here).
    const gt = body?.governedTeam;
    if (gt) {
      const team = String(gt.team ?? '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(team)) return jsonCors({ error: 'governedTeam.team (0x…40) required' }, request, 400);
      if (!(await stewardsOrg())) return jsonCors({ error: 'you do not steward the organization this team belongs to', code: 'not_steward' }, request, 403);
      const key = `org-teams:${org}`;
      const cur = JSON.parse((await env.AUTH_CODES.get(key)) ?? 'null') as { governor?: string; teams?: Record<string, { teamName?: string; grant?: unknown; createdAt?: number }> } | null;
      const teams = { ...(cur?.teams ?? {}) };
      if (gt.grant === null) delete teams[team];
      else teams[team] = { teamName: String(gt.teamName ?? ''), grant: gt.grant ?? null, createdAt: Date.now() };
      await env.AUTH_CODES.put(key, JSON.stringify({ governor: org, teams }));
      return jsonCors({ ok: true, governedTeam: team, removed: gt.grant === null }, request);
    }
    const gw = body?.governedWorkspace;
    if (gw) {
      const ws = String(gw.workspace ?? '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(ws)) return jsonCors({ error: 'governedWorkspace.workspace (0x…40) required' }, request, 400);
      // The caller must STEWARD the governor this projection keys on, verified on chain (`stewardsOrg` above) — not
      // merely hold a home session or a link that says so. The grant it carries is re-verified at the workspace vault
      // downstream, so a bogus projection authorizes nothing; this check keeps a stranger from surfacing a fake
      // workspace row to the org's members.
      if (!(await stewardsOrg())) return jsonCors({ error: 'you do not steward the organization that governs this workspace', code: 'not_steward' }, request, 403);
      await env.AUTH_CODES.put(`org-workspace:${org}`, JSON.stringify({
        workspace: ws, workspaceName: String(gw.workspaceName ?? ''), governor: org, grant: gw.grant ?? null, createdAt: Date.now(),
      }));
      return jsonCors({ ok: true, governedWorkspace: ws }, request);
    }
    // The org's PRIVATE/LOCAL name projection (`org-localname:<org>`) — the name the owner gave an agent that
    // never claimed a public name, so a member who holds it sees a name rather than an address. The caller must
    // steward the agent it names, verified on chain (same check as the governed-workspace write). The portal posts
    // this right after it creates an organization: the creator's link already holds the stewardship grant the new
    // organization signed, so that post verifies. `isLocal:false` records that the
    // agent DOES have a public name (so a surface shows it without the `*`); default true.
    const ln = body?.orgLocalName;
    if (ln) {
      const name = String(ln.name ?? '').trim();
      if (!name) return jsonCors({ error: 'orgLocalName.name required' }, request, 400);
      if (!(await stewardsOrg())) return jsonCors({ error: 'you do not steward this agent', code: 'not_steward' }, request, 403);
      await env.AUTH_CODES.put(`org-localname:${org}`, JSON.stringify({ name, isLocal: ln.isLocal !== false, at: Date.now() }));
      return jsonCors({ ok: true, orgLocalName: name }, request);
    }
    // The organization's COMMON NAME projection (`orgProfile` on the caller's own link). Its own write rather than
    // a field of the upsert below, for three reasons: it must never CREATE a link (a projection of a profile onto
    // a relationship that is not there would invent the relationship); only a steward can have written the record
    // it mirrors, so only a steward may project it (same check as the writes above); and it is re-sent whenever
    // the steward opens the profile card, which must not cost a relationships-doc merge each time. The projection
    // replaces as a WHOLE — it mirrors one vault record, so a field the steward cleared must not survive.
    if (body?.orgProfile !== undefined) {
      const stewardLinkRaw = await env.AUTH_CODES.get(`related:${person}:${org}`);
      const stewardLink = stewardLinkRaw ? (JSON.parse(stewardLinkRaw) as Record<string, unknown>) : null;
      if (!stewardLink || (stewardLink.relationship ?? 'steward') === 'member') {
        return jsonCors({ error: 'you do not steward this organization' }, request, 403);
      }
      const next = sanitizeOrgProfileProjection(body.orgProfile);
      const { orgProfile: prev, ...rest } = stewardLink;
      // Unchanged is the common case (the card re-projects on every open) — skip the write.
      if (JSON.stringify(sanitizeOrgProfileProjection(prev)) !== JSON.stringify(next)) {
        await env.AUTH_CODES.put(`related:${person}:${org}`, JSON.stringify({ ...rest, ...(next.displayName || next.website || next.photo ? { orgProfile: next } : {}) }));
      }
      return jsonCors({ ok: true, orgProfile: next }, request);
    }
  } else {
    // ERC-1271 control-of-person proof (spec-247 external-custodian path, e.g. a demo-jp operator org).
    // AUDIT NEW-RAG-2 — the signed challenge is BOUND to (person, org, content hash, one-shot nonce, expiry):
    // a captured signature is good for ONE write, of exactly that content, within its short window. The
    // server ALWAYS recomputes contentHash + the challenge from the persisted fields — a client digest is
    // never trusted — and burns the nonce so it can't be replayed.
    if (!sig.startsWith('0x')) return jsonCors({ error: 'sig or Bearer session required' }, request, 400);
    const nonce = (body?.nonce ?? '') as Hex;
    const expiry = Number(body?.expiry ?? 0);
    if (!/^0x[0-9a-fA-F]{64}$/.test(nonce) || !Number.isFinite(expiry) || expiry <= 0) {
      return jsonCors({ error: 'nonce (bytes32) + expiry (unix seconds) required for the signed write' }, request, 400);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (expiry < nowSec) return jsonCors({ error: 'write authorization expired' }, request, 401);
    if (expiry > nowSec + 3600) return jsonCors({ error: 'expiry too far in the future (max 1h)' }, request, 400);

    // One-shot nonce: reject a replay of an already-used (person, nonce). TTL just past max expiry.
    const nonceKey = `rag-nonce:${person}:${nonce.toLowerCase()}`;
    if (await env.AUTH_CODES.get(nonceKey)) return jsonCors({ error: 'write nonce already used (replay)' }, request, 401);

    // Recompute the bound challenge SERVER-SIDE from the persisted fields (never trust a client digest).
    const contentHash = relatedAgentWriteContentHash({
      orgAgent: org as Address,
      orgName: (body?.orgName ?? '') as string,
      purpose: (body?.purpose ?? '') as string,
      requestedBy: (body?.requestedBy ?? '') as string,
    });
    // COV-18 (spec 445): v3 binds the chain this home verifies on; v2 does not and is REFUSED from 2026-12-10
    // (`challenge_v2_retired`) — until then a client that sends no `challengeVersion` is a v2 client. The clock is
    // injected from the request's own `Date.now()`, never assumed.
    const version = typeof body?.challengeVersion === 'string' ? body.challengeVersion : 'v2';
    const gate = checkRelatedAgentWriteChallengeVersion(version, () => Date.now());
    if (!gate.ok) return jsonCors({ error: gate.code, error_description: gate.reason }, request, gate.code === 'challenge_v2_retired' ? 401 : 400);
    const fields = { person: person as Address, orgAgent: org as Address, contentHash, nonce, expiry };
    const challenge = gate.version === 'v3'
      ? hashRelatedAgentWriteChallengeV3({ chainId: CHAIN_ID, ...fields })
      : hashRelatedAgentWriteChallenge(fields, { now: () => Date.now() });

    const client = createPublicClient({ transport: http(env.RPC_URL || DEFAULT_RPC_URL) });
    const valid = await verifySignatureClassified(client, { signer: person, digest: challenge, signature: sig }); // classified: a failed read answers false
    if (!valid) return jsonCors({ error: 'not authorized for person (ERC-1271 check failed)' }, request, 401);
    // Burn the nonce only AFTER a valid signature (so a bad-sig probe can't consume a victim's nonce).
    await env.AUTH_CODES.put(nonceKey, '1', { expirationTtl: 3700 });
  }

  // AUDIT NEW-RAG-1 — the recoverable custody descriptor is client-supplied; VALIDATE it server-side
  // (RC-INV-3: re-validates + rebuilds field-by-field, so a smuggled owner id `iss`/`sub` can't be
  // persisted at rest). Fail closed on bad input rather than storing raw bytes.
  let custodyValidated: unknown = undefined;
  if (body?.custody !== undefined && body?.custody !== null) {
    try {
      const descriptor = buildCustodyDescriptor(body.custody as CustodyDescriptor);
      if (descriptor.targetSA.toLowerCase() !== org) return jsonCors({ error: 'descriptor_target_mismatch' }, request, 400);
      custodyValidated = descriptor;
    } catch (e) {
      return jsonCors({ error: 'invalid custody descriptor', detail: e instanceof Error ? e.message : String(e) }, request, 400);
    }
  }

  if (custodyValidated) {
    const refusal = await custodyChangeGuard(env, 'eip155:' + CHAIN_ID + ':' + org);
    if (refusal) return jsonCors({ error: 'custody_account_unavailable' }, request, refusal.status);
  }

  // ── RETIRE THE LINK ───────────────────────────────────────────────────────────────────────────
  // Runs after the same authorization the upsert requires: control of the person SA, proven by a
  // home-session bearer whose `sub` is this person or an ERC-1271 signature over the bound challenge.
  // Deleting a link you control is not a lesser act than creating one, so it is not a lesser gate.
  //
  // Idempotent: removing an absent link reports ok with `removed: false`, because a caller retrying
  // after a timeout should not be told it failed.
  if (body?.remove === true) {
    const had = await env.AUTH_CODES.get(`related:${person}:${org}`);
    // A member's link goes, the server's record that they joined as a member stays: deleting a member link and writing a
    // fresh "steward" one must not turn the invitation's site grant into stewardship (gcid #37).
    try {
      if (had && !linkMaySteward(JSON.parse(had) as { relationship?: string })) await markMember(env.AUTH_CODES, person, org, 'related-orgs:remove');
    } catch { /* an unparseable link carries nothing to mark */ }
    await env.AUTH_CODES.delete(`related:${person}:${org}`);
    const idxNow = JSON.parse((await env.AUTH_CODES.get(`related-idx:${person}`)) ?? '[]') as string[];
    const pruned = idxNow.filter((a) => a.toLowerCase() !== org);
    if (pruned.length !== idxNow.length) {
      await env.AUTH_CODES.put(`related-idx:${person}`, JSON.stringify(pruned));
    }
    // The AUTHORITATIVE doc is not touched here. It is the source this KV projects, it has its own
    // removal (`relationships.merge` + `remove: true`), and quietly writing it from the projection
    // side would invert which one is in charge. A caller retiring a link should do both, in that
    // order; if it does not, the next GET re-synthesizes this row from the doc — which is the
    // projection behaving correctly, not the removal failing.
    return jsonCors({ ok: true, removed: Boolean(had), orgAgent: org }, request, 200);
  }

  // MERGE with any existing record so a partial re-save (e.g. spec-275 name-later, which sends
  // only orgName) NEVER clobbers fields it doesn't carry — delegations, proofHash, custody persist.
  const existing = JSON.parse((await env.AUTH_CODES.get(`related:${person}:${org}`)) ?? '{}') as Record<string, unknown>;
  const pick = <T,>(next: T | undefined, prev: unknown, dflt: T): T => (next !== undefined ? next : (prev as T) ?? dflt);
  // A caller that NAMES a relationship decides it; one that names nothing keeps what is stored; a
  // link that has never carried one is a legacy creator link and reads as steward. 'member' keeps its
  // old stickiness (an authority-only seed must not be silently promoted to custody by a later
  // partial save that omits the field), and 'self' is likewise sticky: a persona does not stop being
  // the same human because some later write forgot to say so.
  const REL = ['steward', 'member', 'self'] as const;
  type Rel = (typeof REL)[number];
  const asked = REL.includes(body?.relationship as Rel) ? (body?.relationship as Rel) : undefined;
  const stored = REL.includes(existing.relationship as Rel) ? (existing.relationship as Rel) : undefined;
  const relationship: Rel =
    asked === 'member' || stored === 'member' ? 'member'
    : asked === 'self' || stored === 'self' ? 'self'
    : (asked ?? stored ?? 'steward');
  // ── A `self` LINK IS A CUSTODY CLAIM (audit 2026-12-02 CR-5) ──────────────────────────────────────────────────
  // "This agent is another name of mine" is believed by other surfaces, so it is written only when the chain agrees:
  // the credential behind this session custodies the linked agent (`isCustodian` / `hasPasskey`, the session's own
  // credential — never one the body names). The signed-write path proves the person consented, not that the agent is
  // theirs, so it cannot newly claim one. A link already recorded as `self` keeps it (a rename is not a new claim).
  if (relationship === 'self' && stored !== 'self') {
    const proved = bearer && bearerSession ? await sessionCustodies(env, bearerSession, bearer, resolveOrigin(request, env), org as Address) : false;
    if (!proved) return jsonCors({ error: 'not another name of yours — your credential does not custody that agent on chain', code: 'not_custodian' }, request, 403);
  }
  const displayName = typeof body?.displayName === 'string' ? body.displayName.trim().slice(0, 80) : '';
  // spec 342 — validate the projected status against the closed codelist; absent leaves the
  // existing value alone (a partial re-save must not silently reactivate a retired org).
  if (body?.status !== undefined && !['active', 'inactive', 'deleted'].includes(String(body.status))) {
    return jsonCors({ error: 'status must be one of active | inactive | deleted' }, request, 400);
  }
  // ── A MEMBER NEVER CARRIES STEWARDSHIP (gcid #37) ────────────────────────────────────────────────────────────
  // This route writes the caller's OWN link, so what it stores is the caller's say-so. A workspace member holds a
  // `workspace → member` site grant with the stewardship caveat shape; written here as `stewardshipDelegation` it
  // verified as stewardship everywhere (GCID Admin on the operator workspace included). So:
  //   - a member link is recorded server-side (`steward-record.ts`); the record outlives the link;
  //   - a member link, or a person so recorded, may not be given a stewardship grant here. Only the co-manager
  //     ceremony, which the server verifies, makes a member a steward.
  // Creators are unaffected: their org is new to them, so nothing is recorded and their grant is stored as before.
  // `null` (withdrawing a grant) is always allowed.
  if (relationship === 'member') await markMember(env.AUTH_CODES, person, org, 'related-orgs:member-link');
  if (body?.stewardshipDelegation != null && (relationship === 'member' || (await isMarkedMember(env.AUTH_CODES, person, org)))) {
    return jsonCors({ error: 'a member’s link cannot carry a stewardship grant — a steward of this organization makes you a co-manager instead' }, request, 403);
  }
  const link = {
    ...existing,
    orgAgent: org,
    orgName: pick(body?.orgName, existing.orgName, ''),
    purpose: pick(body?.purpose, existing.purpose, ''),
    requestedBy: pick(body?.requestedBy, existing.requestedBy, ''),
    siteDelegation: pick(body?.siteDelegation, existing.siteDelegation, null),
    // spec 246 — persist the read delegations (previously dropped on this path).
    // A member link keeps none — not even one stored before 2026-10-02, when the join wrote its site grant here.
    stewardshipDelegation: relationship === 'member' ? null : pick(body?.stewardshipDelegation, existing.stewardshipDelegation, null),
    membershipDelegation: pick(body?.membershipDelegation, existing.membershipDelegation, null),
    proofHash: pick(body?.proofHash, existing.proofHash, null),
    // spec 271 (W0a) — persist the VALIDATED recoverable custody descriptor (NEW-RAG-1). Stored in
    // the same person-scoped KV the owner controls; read back by recoverCustodian (W0b).
    custody: custodyValidated !== undefined ? custodyValidated : (existing.custody ?? null),
    // spec 275 — agent kind + parent (defaults keep legacy org links person-parented).
    kind: pick(body?.kind, existing.kind, 'org'),
    parent: pick(body?.parent, existing.parent, person).toLowerCase(),
    ...(/^0x[0-9a-fA-F]{40}$/.test(String(body?.governor ?? '')) ? { governor: String(body!.governor).toLowerCase() } : {}),
    relationship,
    ...(displayName ? { displayName } : {}),
    // spec 342 — set only when the caller decided something; otherwise whatever `...existing` held
    // stands, and a link that never carried a status keeps not carrying one (absent = active).
    ...(body?.status !== undefined ? { status: String(body.status) } : {}),
    createdAt: (existing.createdAt as number) ?? Date.now(),
  };
  // Index the WHOLE tree under the person (root) so the home renders org-treasuries too (MAM-D7).
  await env.AUTH_CODES.put(`related:${person}:${org}`, JSON.stringify(link));
  const idx = JSON.parse((await env.AUTH_CODES.get(`related-idx:${person}`)) ?? '[]') as string[];
  if (!idx.includes(org)) {
    idx.push(org);
    await env.AUTH_CODES.put(`related-idx:${person}`, JSON.stringify(idx));
  }
  // Member seeds (external custodian path): also project onto the org's inbound roster so the
  // steward's Members panel / org-directory can find them without a naming-service claim.
  // NOT FOR A GOVERNED WORKSPACE (2026-10-02): a workspace agent has no roster — its members are the governing
  // organization's, projected onto `delegated-idx:<governor>` by the join's own membership write. The wire on
  // this link is the member's READ of the workspace's records and stays on the link; it is not a roster row.
  //
  // ONLY WITH THE ORGANIZATION'S SIDE (gcid #60). Everything on this link is the caller's say-so, and a steward is
  // served these rows as the organization's invited members (received-delegations, the roster, the recipient
  // picker). Before this, any signed-in person could put themselves on any organization's list. As on
  // /connect/org-membership since 2026-11-18, a row is written only when the organization admitted this person: a
  // grant on the link that the ORGANIZATION signed to them (org → person, ERC-1271, in its window, unrevoked on
  // chain). The person's own member → org delegation has the wrong delegator and never counts. Without it the
  // caller's own link is still written, as above; the organization's list is left alone.
  if (relationship === 'member' && link.membershipDelegation && !(link as { governor?: string }).governor && (await orgAdmitted(env, org, person, link))) {
    const dKey = `delegated-idx:${org}`;
    const dIdx = JSON.parse((await env.AUTH_CODES.get(dKey)) ?? '[]') as Array<{ orgAgent: string; orgName: string; displayName?: string; delegation: unknown }>;
    if (!dIdx.some((x) => x.orgAgent.toLowerCase() === person)) {
      dIdx.push({
        orgAgent: person,
        orgName: displayName || String(link.orgName || ''),
        ...(displayName ? { displayName } : {}),
        delegation: link.membershipDelegation,
      });
      await env.AUTH_CODES.put(dKey, JSON.stringify(dIdx));
    } else if (displayName) {
      const row = dIdx.find((x) => x.orgAgent.toLowerCase() === person);
      if (row) { row.displayName = displayName; await env.AUTH_CODES.put(dKey, JSON.stringify(dIdx)); }
    }
  }
  // spec 323 W1 — mirror into the person's AUTHORITATIVE vault doc when this write rides their own
  // home session (the DO op is self-gated; the external-custodian sig path has no person session,
  // so its links surface in the doc at the person’s next home view — see the GET reconcile above).
  if (bearer) {
    const { mergeRelationshipEntry } = await import('../lib/relationships-doc');
    const wrote = await mergeRelationshipEntry(env, person, bearer, {
      org,
      relationship,
      ...(link.orgName ? { orgName: String(link.orgName) } : {}),
      ...(link.kind ? { kind: String(link.kind) } : {}),
      ...(link.parent ? { parent: String(link.parent) } : {}),
      ...(link.stewardshipDelegation ? { delegations: [link.stewardshipDelegation] } : link.membershipDelegation ? { delegations: [link.membershipDelegation] } : {}),
    });
    // THE VAULT IS THE RECORD: a link that reached only this Home's projection is NOT recorded, and is said so — her agent
    // reads the vault (2026-12-02: alice-dues-fund.treasury "recorded" here, absent from her relationships.data).
    if (!wrote.ok) return jsonCors({ ok: false, error: `the link is in this Home's list but NOT in your vault (the record your agent reads): ${wrote.error}`, code: 'vault_write_failed', projected: true }, request, 502);
    return jsonCors({ ok: true, vault: 'written' }, request);
  }
  // No person session on this path (an external custodian's signature): the vault catches up at her next Home view.
  return jsonCors({ ok: true, vault: 'deferred' }, request);
};
