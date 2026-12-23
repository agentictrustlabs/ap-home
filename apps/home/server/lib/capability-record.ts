// spec 323 W2 — server-side client for the person's OWN-OWN capability records on their
// InteractionsDO (`record.get`/`record.put`, self-gated over the interactions grant). The
// authoritative, delegation-authorized, KEK-encrypted home for `impact-profile` / `skills.data` /
// `home.manifest`; the Home's KV copy is a rebuildable cache. App→a2a(DO)→MCP (ADR-0044): this
// helper hits a2a, never demo-mcp directly.
interface CapEnv { A2A_CUSTODY_URL?: string }
const base = (env: CapEnv): string | null => (env.A2A_CUSTODY_URL?.trim() ? env.A2A_CUSTODY_URL.replace(/\/$/, '') : null);

/** A successful record.get explicitly returns null for a missing record. A
 * refusal, network error or malformed reply leaves the record unknown. */
export async function readCapabilityRecordResult<T>(env: CapEnv, person: string, bearer: string, recordType: string):
  Promise<{ ok: true; record: T | null } | { ok: false }> {
  const b = base(env);
  if (!b || !bearer) return { ok: false };
  try {
    const r = await fetch(`${b}/interactions/${person.toLowerCase()}/record.get`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: bearer, recordType }),
    });
    if (r.status !== 200 || r.redirected) return { ok: false };
    const out = (await r.json()) as { ok?: boolean; record?: T | null; error?: unknown } | null;
    if (out?.ok !== true || out.error !== undefined || !Object.hasOwn(out, 'record') || out.record === undefined) return { ok: false };
    return { ok: true, record: out.record };
  } catch {
    return { ok: false };
  }
}

/** Existing readers that only need a value can continue to use the nullable API. */
export async function readCapabilityRecord<T>(env: CapEnv, person: string, bearer: string, recordType: string): Promise<T | null> {
  const result = await readCapabilityRecordResult<T>(env, person, bearer, recordType);
  return result.ok ? result.record : null;
}

/** Write the person's capability record to the authoritative DO. Returns whether it landed (409 =
 *  interactions plane not enabled — the KV cache still holds it until the person's ceremony). */
export async function writeCapabilityRecord(env: CapEnv, person: string, bearer: string, recordType: string, record: unknown): Promise<boolean> {
  const b = base(env);
  if (!b || !bearer) return false;
  try {
    const r = await fetch(`${b}/interactions/${person.toLowerCase()}/record.put`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: bearer, recordType, record }),
    });
    return r.ok;
  } catch {
    return false;
  }
}
