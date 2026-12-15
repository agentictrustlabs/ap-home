// Only the person's Home can choose which fields to preselect on Salt Exchange's
// public-name review. These flags contain no profile values and never authorize a write.
import { preferencesOf, PREFERENCES_RECORD } from '@agenticprimitives/context';
import { z } from 'zod';

const flags = z.strictObject({ displayName: z.boolean(), description: z.boolean(), siteUrl: z.boolean() });
const request = z.strictObject({
  session: z.string().trim().min(1),
  owner: z.string().regex(/^0x[0-9a-f]{40}$/),
  set: flags.optional(),
});
const stored = z.looseObject({
  type: z.literal('ap.context.person-preferences.v1'),
  saltExchangeNaming: flags.optional(),
});
type Defaults = z.infer<typeof flags>;

/** Only a successful vault read returning null means "no preferences yet". */
export function namingDefaults(raw: unknown): Defaults | null {
  if (raw === null) return null;
  const result = stored.safeParse(raw);
  if (!result.success) throw new Error('Preferences unavailable');
  return result.data.saltExchangeNaming ?? null;
}

/** Each editor owns its section only. The DO repeats this merge against the
 * latest record under its lock, so a stale Ask cannot revert the Home's choice. */
export function mergePreferences(current: unknown, change: unknown, namingOnly = false) {
  const defaults = namingDefaults(current);
  if (namingOnly) {
    const requested = flags.safeParse(change);
    if (!requested.success) throw new Error('Invalid preferences');
    return { ...(current ?? preferencesOf(null)), saltExchangeNaming: requested.data };
  }
  if (!stored.safeParse(change).success) throw new Error('Invalid preferences');
  return { ...preferencesOf(change), ...(defaults ? { saltExchangeNaming: defaults } : {}) };
}

type Verify = (session: string) => Promise<{ ok: true; sa: string } | { ok: false; status: number }>;
type Vault = (owner: string, op: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export async function publicNamePreferences(body: unknown, verifyHome: Verify, vault: Vault): Promise<Response> {
  const reply = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: { 'cache-control': 'private, no-store' } });
  const unavailable = () => reply({ ok: false, error: 'Preferences unavailable' }, 503);
  const parsed = request.safeParse(body);
  if (!parsed.success) return reply({ ok: false, error: 'Invalid request' }, 400);
  const { owner, session, set } = parsed.data;
  try {
    const who = await verifyHome(session);
    if (!who.ok && who.status >= 500) return unavailable();
    if (!who.ok || who.sa.toLowerCase() !== owner)
      return reply({ ok: false, error: 'Home sign-in required' }, who.ok ? 403 : 401);
    const recordType = PREFERENCES_RECORD;
    if (set) {
      // The DO performs a strict read, merge and write in one serialized operation.
      const result = await vault(owner, 'internal.coordination.vaultWrite', { recordType, namingOnly: true, record: set });
      if (result.ok !== true) return unavailable();
      return reply({ ok: true, owner, defaults: set });
    }
    const result = await vault(owner, 'internal.coordination.vaultRead', { recordType });
    if (result.ok !== true) return unavailable();
    return reply({ ok: true, owner, defaults: namingDefaults(result.data) });
  } catch {
    return unavailable();
  }
}
