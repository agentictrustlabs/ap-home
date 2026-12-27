// Ring 0 spec 466 L45. Tells this Home's runtime that someone is about to write to the chain, while they read a code
// from their mail or choose a name. It carries nothing and nobody waits for it: the step itself makes every check.
const AGAIN_AFTER_MS = 60_000;
let said = -Infinity;

export function chainReady(now: number = Date.now(), ask: typeof fetch = fetch): void {
  if (now - said < AGAIN_AFTER_MS) return;
  said = now;
  void ask('/a2a/custody/ready', { method: 'POST', cache: 'no-store' }).catch(() => undefined);
}
