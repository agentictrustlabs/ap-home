// /connect/skills — the person's PRIVATE skill claims (spec 282 Phase 2b).
//
// Two-tier (spec 282): the full skill-claim set is PRIVATE, held in the person's Connect-home vault (KV,
// the same private-VC store as related-orgs); the agent publicly asserts only a chosen subset via its
// `atl:skills` profile property (owner-signed, separate). This route is the PRIVATE tier: session-
// authorized read/write of the claim set, keyed by the person SA. Never public; never travels as graph
// state (ADR-0025/0040). The public assertion is a separate on-chain write the SA signs.
import { importJwks } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { getServer, resolveOrigin, ownIssuer, type FnContext } from '../_lib/server-broker';
import { isAllowedClientOrigin } from '../../src/lib/oidc-clients';

function cors(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  return origin && isAllowedClientOrigin(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', vary: 'Origin' }
    : {};
}
const jsonCors = (body: unknown, request: Request, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...cors(request) } });

export const onRequestOptions = async ({ request }: FnContext): Promise<Response> =>
  new Response(null, { status: 204, headers: cors(request) });

/** Verify the home-session token and return the person SA (lowercased), or null. */
async function personFrom(request: Request, env: FnContext['env']): Promise<string | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const v = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env) }, env.AUTH_CODES);
  if (!v.ok) return null;
  return (v.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase() || null;
}

/**
 * One entry in the owner's private capability record. `label` predates the vocabulary settling on
 * "capability" (ADR-0051) and stays as the wire key so existing records keep loading; everything the
 * profile projects — id, description, tags, examples — is carried alongside it.
 */
interface SkillRecord {
  label: string;
  skillId?: string;
  relation?: string;
  proficiency?: number;
  asserted: boolean;
  createdAt?: number;
  /** Structured fields (ADR-0051): these are what `profile.capabilities[]` and the A2A card project. */
  capabilityId?: string;
  description?: string;
  tags?: string[];
  examples?: string[];
}

/** The record key. `skills.data` is the same record under its pre-ADR-0051 name — read for migration. */
const CAPABILITY_KEY = 'capabilities.data';
const LEGACY_CAPABILITY_KEY = 'skills.data';

export const onRequestGet = async ({ request, env }: FnContext): Promise<Response> => {
  const person = await personFrom(request, env);
  if (!person) return jsonCors({ error: 'home session required' }, request, 401);
  const bearer = (request.headers.get('authorization') ?? '').slice(7);
  // spec 323 W2 — the person's vault `skills.data` (their InteractionsDO) is AUTHORITATIVE; KV is a
  // rebuildable cache. Read the DO first and reconcile the cache; fall to the cache only when the
  // plane isn't enabled (empty is an answer, ADR-0013 — not a second mechanism).
  const { readCapabilityRecord } = await import('../lib/capability-record');
  // Migration read (ADR-0013): the record moved key when the vocabulary settled. New key first; the old
  // one only while the new is absent. A write always lands on the new key, so a record migrates the
  // first time its owner saves.
  let authoritative = await readCapabilityRecord<SkillRecord[]>(env, person, bearer, CAPABILITY_KEY);
  if (!authoritative || authoritative.length === 0) {
    authoritative = await readCapabilityRecord<SkillRecord[]>(env, person, bearer, LEGACY_CAPABILITY_KEY);
  }
  if (Array.isArray(authoritative)) {
    await env.AUTH_CODES.put(`skills:${person}`, JSON.stringify(authoritative));
    return jsonCors({ skills: authoritative }, request);
  }
  const skills = JSON.parse((await env.AUTH_CODES.get(`skills:${person}`)) ?? '[]') as SkillRecord[];
  return jsonCors({ skills }, request);
};

// POST — replace the person's full managed claim set (the UI sends the whole list; small + atomic).
export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const person = await personFrom(request, env);
  if (!person) return jsonCors({ error: 'home session required' }, request, 401);
  const body = (await request.json().catch(() => null)) as { skills?: SkillRecord[] } | null;
  if (!Array.isArray(body?.skills)) return jsonCors({ error: 'skills[] required' }, request, 400);
  // Sanitize: keep only well-formed records; cap the set.
  const clean: SkillRecord[] = body!.skills
    .filter((s) => s && typeof s.label === 'string' && s.label.trim())
    .slice(0, 64)
    .map((s) => ({
      label: String(s.label).trim().slice(0, 80),
      skillId: typeof s.skillId === 'string' ? s.skillId : undefined,
      relation: typeof s.relation === 'string' ? s.relation : 'hasSkill',
      proficiency: typeof s.proficiency === 'number' ? Math.max(0, Math.min(10000, s.proficiency)) : undefined,
      asserted: s.asserted === true,
      createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
      // Structured capability fields (ADR-0051). Bounded like every other field here — this record is
      // owner-supplied and ends up projected onto a public card, so it is sanitised on the way IN.
      ...(typeof s.capabilityId === 'string' && s.capabilityId.trim()
        ? { capabilityId: s.capabilityId.trim().slice(0, 120) } : {}),
      ...(typeof s.description === 'string' && s.description.trim()
        ? { description: s.description.trim().slice(0, 400) } : {}),
      ...(Array.isArray(s.tags)
        ? { tags: s.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).slice(0, 12).map((t) => t.trim().slice(0, 40)) } : {}),
      // ARD allows 2–5 representative queries; cap at 5 so a projection can never over-claim.
      ...(Array.isArray(s.examples)
        ? { examples: s.examples.filter((e): e is string => typeof e === 'string' && !!e.trim()).slice(0, 5).map((e) => e.trim().slice(0, 200)) } : {}),
    }));
  await env.AUTH_CODES.put(`skills:${person}`, JSON.stringify(clean));
  // spec 323 W2 — mirror into the authoritative vault record (best-effort; a person whose
  // interactions plane isn't enabled keeps the KV copy until their ceremony re-syncs it).
  const bearer = (request.headers.get('authorization') ?? '').slice(7);
  const { writeCapabilityRecord } = await import('../lib/capability-record');
  await writeCapabilityRecord(env, person, bearer, CAPABILITY_KEY, clean);
  return jsonCors({ ok: true, count: clean.length }, request);
};
