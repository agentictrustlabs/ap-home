// spec 323 W1 — the AUTHORITATIVE person↔org graph is the person's vault `relationships.data`
// (written via their InteractionsDO, spec 322 W3d). The Home's `related:*` KV is a rebuildable
// PROJECTION/cache of it. These helpers read/merge the vault doc through the person's DO using the
// person's own home-session bearer (the DO op is self-gated) — reconciling the projection from its
// source is not a fallback mechanism (ADR-0013; same doctrine as membership.ts).
export interface RelationshipEntryV1 {
  org: string;
  relationship: 'member' | 'steward' | 'self';
  orgName?: string;
  /** spec 323 W1-tail — the managed-tree shape (spec 275): kind ∈ {org,org-treasury,person-treasury}
   *  and the parent this agent hangs under. Lets a second Home rebuild the whole tree from the vault. */
  kind?: string;
  parent?: string;
  delegationHash?: string;
  delegations?: unknown[];
  updatedAt: string;
}
export interface RelationshipsDocV1 { orgs: Record<string, RelationshipEntryV1> }

interface DocEnv { A2A_CUSTODY_URL?: string }

const base = (env: DocEnv): string | null => (env.A2A_CUSTODY_URL?.trim() ? env.A2A_CUSTODY_URL.replace(/\/$/, '') : null);

/** The person's authoritative relationships doc, or null when their interactions plane isn't
 *  enabled / the transport is unconfigured (empty is an answer — the projection then stands alone). */
export async function readRelationshipsDoc(env: DocEnv, person: string, bearer: string): Promise<RelationshipsDocV1 | null> {
  const b = base(env);
  if (!b || !bearer) return null;
  try {
    const r = await fetch(`${b}/interactions/${person.toLowerCase()}/relationships.get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: bearer }),
    });
    if (!r.ok) return null;
    const out = (await r.json()) as { ok?: boolean; relationships?: RelationshipsDocV1 };
    return out.ok && out.relationships ? out.relationships : null;
  } catch {
    return null;
  }
}

/** The write of one entry into the person's AUTHORITATIVE doc, CHECKED (2026-12-02). It used to be best-effort with its
 *  response dropped: a steward link written while the person's signing session had lapsed reached the Home's KV and never
 *  her vault, the Home reported the link recorded, and her agent — which reads only the vault — found no treasury. The vault
 *  is the record: the outcome is returned, and the caller says it when it is not ok. */
export async function mergeRelationshipEntry(
  env: DocEnv,
  person: string,
  bearer: string,
  entry: Partial<RelationshipEntryV1> & { org: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const b = base(env);
  if (!b) return { ok: false, error: 'no runtime is configured to reach the person\'s vault' };
  if (!bearer) return { ok: false, error: 'no session to write the person\'s vault with' };
  try {
    const r = await fetch(`${b}/interactions/${person.toLowerCase()}/relationships.merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: bearer, entry }),
    });
    const out = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (r.ok && out.ok !== false) return { ok: true };
    return { ok: false, error: String(out.error ?? `the vault refused the link (HTTP ${r.status})`) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
