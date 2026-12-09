// LAST ANSWER, SHOWN WHILE THE NEXT ONE IS READ — the in-memory snapshot behind "a workspace opens instantly".
//
// A page that was already read in this tab paints its last answer at once and re-reads behind it; the fresh answer
// replaces the snapshot when it lands. This is a cache, not a fallback (ADR-0013): it holds only what the ONE read
// path answered, a failed read is never stored, and every mount still re-reads. It lives in module memory only —
// nothing from a vault is written to browser storage — so a reload starts empty. Keys carry the session token (or
// the signed-in agent), so one person's answer is never shown to the next person to sign in on this tab.
const MAX = 200;
const store = new Map<string, unknown>();

export function peekSnapshot<T>(key: string | null | undefined): T | undefined {
  return key ? (store.get(key) as T | undefined) : undefined;
}

export function keepSnapshot<T>(key: string | null | undefined, value: T): void {
  if (!key) return;
  store.delete(key); // re-insert so the oldest key is the least recently written
  store.set(key, value);
  if (store.size > MAX) store.delete(store.keys().next().value as string);
}

/** Merge one field into an object snapshot (each read of a page lands on its own). */
export function mergeSnapshot<T extends object>(key: string | null | undefined, patch: Partial<T>): void {
  if (!key) return;
  keepSnapshot(key, { ...(peekSnapshot<T>(key) ?? {}), ...patch });
}

export function dropSnapshots(): void {
  store.clear();
}
