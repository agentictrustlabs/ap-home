// Spec 448 §P. Only account creation has a pre-session path.
export type DeployCaller = 'sign-up' | { person: string; credential: string };
interface Settings {
  OPS?: D1Database;
  SIGNUP_DEPLOY_DAILY_QUOTA?: string;
  SESSION_DEPLOY_DAILY_CAP?: string;
}
type Refusal = { status: 429 | 503; error: string };
const unavailable: Refusal = { status: 503, error: 'deployment sponsorship unavailable' };
const ledger = 'deployment_reservations';
const init = `CREATE TABLE IF NOT EXISTS ${ledger} (
  day TEXT NOT NULL, hour TEXT NOT NULL, phase TEXT NOT NULL, category TEXT NOT NULL, subject TEXT NOT NULL
)`;
const index = `CREATE INDEX IF NOT EXISTS deployment_by_day ON ${ledger}(day, phase, category, subject, hour)`;

// The OPS database is private to one estate. Do not store a raw client address or credential.
async function dailySubject(day: string, category: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
    JSON.stringify(['deployment-reservation-v1', day, category, value.toLowerCase()]),
  ));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export const SIGNUP_DEPLOY_DAILY_QUOTA_DEFAULT = 200;
export const SIGNUP_SUBMITS_PER_ADDRESS_PER_HOUR = 10;
export const SESSION_DEPLOY_DAILY_CAP_DEFAULT = 50;

export async function reserveDeploy(
  env: Settings, caller: DeployCaller, address: string | undefined,
  phase: 'build' | 'submit', now = new Date(),
): Promise<Refusal | null> {
  const db = env.OPS;
  const signup = caller === 'sign-up';
  const input = signup ? address?.trim() : caller.credential;
  const raw = signup ? env.SIGNUP_DEPLOY_DAILY_QUOTA : env.SESSION_DEPLOY_DAILY_CAP;
  const limit = Number(raw ?? (signup ? SIGNUP_DEPLOY_DAILY_QUOTA_DEFAULT : SESSION_DEPLOY_DAILY_CAP_DEFAULT));
  if (!db || !input || !Number.isSafeInteger(limit) || limit <= 0) return unavailable;
  try {
    const day = now.toISOString().slice(0, 10);
    const hour = now.toISOString().slice(11, 13);
    const category = signup ? 'signup' : 'credential';
    const subject = await dailySubject(day, category, input);
    for (const sql of [init, index]) {
      if ((await db.prepare(sql).run()).success !== true) return unavailable;
    }
    // Retain the preceding day as well, so an in-flight worker at midnight
    // never deletes the prior day's counter out from under another request.
    const cutoff = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    if ((await db.prepare(`DELETE FROM ${ledger} WHERE day < ?`).bind(cutoff).run()).success !== true) return unavailable;
    // SQLite serializes this conditional insert. No read/modify/write race between workers.
    const result = await db.prepare(`INSERT INTO ${ledger} (day, hour, phase, category, subject)
      SELECT ?, ?, ?, ?, ?
      WHERE (SELECT count(*) FROM ${ledger} WHERE day=? AND phase=? AND category=?
             ${signup ? '' : 'AND subject=?'}) < ?
      ${signup ? `AND (SELECT count(*) FROM ${ledger} WHERE day=? AND phase=? AND category=?
             AND subject=? AND hour=?) < ?` : ''}`).bind(
      day, hour, phase, category, subject, day, phase, category,
      ...(signup ? [limit, day, phase, category, subject, hour, SIGNUP_SUBMITS_PER_ADDRESS_PER_HOUR] : [subject, limit]),
    ).run();
    if (result.success !== true) return unavailable;
    if (result.meta?.changes === 0) return { status: 429, error: 'deployment sponsorship limit reached' };
    return result.meta?.changes === 1 ? null : unavailable;
  } catch {
    return unavailable;
  }
}
