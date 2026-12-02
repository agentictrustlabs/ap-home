// WHEN AN ORGANIZATION'S GRANT PREDATES A RECORD SCOPE — the seam between the calls that hit it and the one place that
// can offer the remedy (REVIEW2 HOME-integration B1, spec 448 §0).
//
// The organization pages read and write through the organization's own agent, under the interactions grant IT holds.
// A grant signed before the Home added a record scope answers `record_scope_denied` for that record until someone who
// custodies the organization re-issues it. Promptless homes (key service, demo persona) re-issue silently at load
// (`refreshStewardedGrantCoverage`); a passkey or wallet steward is ASKED, once, by the offer the portal mounts
// (`GrantScopeOfferHost`), which registers itself here. A call that is refused this way waits for that answer and, when
// the grant was re-issued, is tried once more. No handler, or a declined offer, leaves the refusal as it was.
//
// This module decides nothing about authority: the offer only appears for a session whose credential custodies the
// organization on chain, and the organization's object verifies the re-issued grant like any other.
import type { Address } from '@agenticprimitives/types';

/** Asked when `agent`'s grant refused a record for want of a scope. Resolves true only when the grant was re-issued. */
export type ScopeRecoveryHandler = (agent: Address) => Promise<boolean>;

let handler: ScopeRecoveryHandler | null = null;
const inflight = new Map<string, Promise<boolean>>();

/** Register the one handler (the portal's offer host). Returns the unregister function. */
export function setScopeRecoveryHandler(h: ScopeRecoveryHandler): () => void {
  handler = h;
  return () => { if (handler === h) handler = null; };
}

/** Is this the vault's per-record scope refusal? */
export function isScopeDenied(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.message} ${String((e as { code?: unknown }).code ?? '')}` : typeof e === 'string' ? e : '';
  return /record_scope_denied/.test(msg);
}

/** Ask the handler about `agent`, once for every call that is waiting on the same agent. */
export function recoverScope(agent: Address): Promise<boolean> {
  const h = handler;
  if (!h) return Promise.resolve(false);
  const key = agent.toLowerCase();
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = h(agent).catch(() => false).finally(() => { inflight.delete(key); });
  inflight.set(key, p);
  return p;
}

/** Run `op`; when it is refused `record_scope_denied` and the grant is re-issued, run it once more. */
export async function withScopeRecovery<T>(agent: Address, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    if (!isScopeDenied(e) || !(await recoverScope(agent))) throw e;
    return op();
  }
}
