// One account's operations take turns. An operation carries the account's next number, read when it is built; two built
// at once carry the same number, one lands and the other can only fail (found live, 2026-12-28: a new person's first
// permission for an app and the coins put in their treasury). Different accounts do not wait for each other.
const last = new Map<string, Promise<unknown>>();
export function inAccountOrder<T>(account: string, run: () => Promise<T>): Promise<T> {
  const key = account.toLowerCase();
  const mine = (last.get(key) ?? Promise.resolve()).then(run, run);
  last.set(key, mine);
  void mine.catch(() => undefined).then(() => { if (last.get(key) === mine) last.delete(key); });
  return mine;
}
