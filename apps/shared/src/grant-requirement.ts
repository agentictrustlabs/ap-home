// WHAT A STORED GRANT MUST CARRY, judged against the grant the product actually builds (audit P3-6; the live defect of
// 2026-12-02, when a hand-written "read+write on every required scope" refused every interactions grant the Home built,
// because the canonical grant gives DM bodies READ only).
//
// The access a required resource must have is the access the CANONICAL scope definition gives it — the union of the ops
// of every canonical group that names it — never a second list. A wire meets the requirement when, among its groups on
// the deployment's vault server, the ops naming each required resource include at least that access, however the
// builder grouped them. A resource the canonical definition never names has no access to require and fails closed.
import type { RecordScopeOp, RecordScopeSpec } from '@agenticprimitives/fabric/interactions';

export interface ScopeRequirement {
  resource: string;
  /** The ops the canonical definition gives `resource`; empty when it names it nowhere (then nothing meets it). */
  ops: RecordScopeOp[];
}

/** The requirement for `resources`, read from `canonical`. */
export function scopeRequirement(canonical: ReadonlyArray<RecordScopeSpec>, resources: readonly string[]): ScopeRequirement[] {
  return resources.map((resource) => {
    const ops = new Set<RecordScopeOp>();
    for (const g of canonical) if (g.resources.includes(resource)) for (const o of g.ops) ops.add(o);
    return { resource, ops: [...ops] };
  });
}

/** Do `groups` (already restricted to one vault server) carry every required resource with at least its access? */
export function groupsMeetRequirement(
  groups: ReadonlyArray<{ resources: readonly string[]; ops: readonly string[] }>,
  requirement: readonly ScopeRequirement[],
): boolean {
  return requirement.every(({ resource, ops }) => {
    if (!ops.length) return false;
    const held = new Set<string>();
    for (const g of groups) if (g.resources.includes(resource)) for (const o of g.ops) held.add(o);
    return ops.every((o) => held.has(o));
  });
}
