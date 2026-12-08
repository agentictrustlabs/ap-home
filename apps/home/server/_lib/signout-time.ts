import type { KVNamespace } from './server-broker';

const key = (subject: string) => 'sso-signed-out:' + subject.slice(-42).toLowerCase();

// App ID tokens can live for at most 30 days. Keep the cutoff until every older token has expired.
export function recordSignout(store: KVNamespace, person: string) {
  const time = Math.floor(Date.now() / 1000);
  return store.put(key(person), String(time), { expirationTtl: 31 * 86400, onlyIfGreater: true });
}

export async function sessionEnded(store: KVNamespace, sub: string, issuedAt?: number) {
  const cutoff = await store.get(key(sub));
  if (cutoff === null) return false;
  return typeof issuedAt !== 'number' || !Number.isFinite(issuedAt) || !(issuedAt > Number(cutoff));
}
