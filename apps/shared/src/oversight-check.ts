// IS THIS WIRE THE ORGANIZATION'S OVERSIGHT DELEGATION — by what it IS (spec 445; audit RUNC-1).
//
// ONE definition of stewardship in this repository: `@agenticprimitives/context` `chainStewardshipCheck`, which
// reads the ontology's `OVERSIGHT_DELEGATION` (every caveat is allowedTargets · timestamp · value, each at most
// once; the targets name every governance contract and nothing outside the declared set; the window is current;
// the value is zero), then asks the chain (the org's code class, its signature, the revocation).
//
// The SHAPE half of that test is pure, and the package keeps it inside the closure it returns, so a caller that wants
// the shape alone has only one honest way to get it: say so. `oversightShapeCheck` below is that pure shape test, over
// the SAME ontology rule (`OVERSIGHT_DELEGATION`, `oversightCaveatRule`) and the same decoders. It never reads a chain
// and never stands in for one — a stub chain that answered "a contract exists, signed, unrevoked" would be a lie told
// to the package's code-class gate. `oversight-shape.test.ts` runs it beside the real `chainStewardshipCheck` over
// every fixture so the two cannot drift apart.
//
// Server-side only (it imports the context package). The pure target lists are in `./oversight-targets.ts`.
import { decodeAllowedTargetsTerms, decodeTimestampTerms, hashDelegation } from '@agenticprimitives/delegation';
import { OVERSIGHT_DELEGATION, oversightCaveatRule } from '@agenticprimitives/ontology';
import { oversightCheckInputs, type OversightContracts } from './oversight-targets';

// Home also runs the full package check with its actual chain reader.
export { chainStewardshipCheck } from '@agenticprimitives/context';
export { oversightCheckInputs };

type Addr = `0x${string}`;

/**
 * The SHAPE verdict alone: is `wire`, from `org` to `person`, an oversight delegation by its caveats?
 *
 * IT PROVES NO SIGNATURE, NO LIVENESS AND NO ACCOUNT CLASS — it reads no chain at all. Two callers keep their own
 * chain verification because they already have one with behaviour the package's does not carry — the interactions
 * object's memoised `verifyWire`, the Home server's bounded-retry `verifyDelegation` — and MUST run it after this
 * returns true. A caller with no such path uses `chainStewardshipCheck` itself (the runtime's standing reads do).
 */
export function oversightShapeCheck(
  contracts: OversightContracts,
  /** The estate's delegation domain. The wire is hashed (as the package hashes it before it asks the chain), and a
   *  wire that does not hash is not stewardship here either. */
  domain: { chainId: number; delegationManager: string | undefined; now?: () => number },
): (input: { org: string; person: string; wire: unknown }) => Promise<boolean> {
  const input = oversightCheckInputs(contracts);
  const low = (v: unknown): string => typeof v === 'string' ? v.toLowerCase() : '';
  const isAddr = (v: string): boolean => /^0x[0-9a-f]{40}$/.test(v);
  const kindOf = new Map<string, 'allowedTargets' | 'timestamp' | 'value'>();
  for (const [kind, enforcer] of [['allowedTargets', input.allowedTargetsEnforcer], ['timestamp', input.timestampEnforcer], ['value', input.valueEnforcer]] as const) {
    if (isAddr(low(enforcer)) && oversightCaveatRule(kind)) kindOf.set(low(enforcer), kind);
  }
  const required = input.governanceTargets.map((t) => low(t));
  const permitted = new Set([...required, ...input.alsoPermittedTargets.map((t) => low(t))].filter(isAddr));
  const configured = required.length > 0 && required.every(isAddr);

  const isOversightDelegation = (caveats: Array<{ enforcer?: unknown; terms?: unknown }>): boolean => {
    if (!configured) return false;
    const seen = new Map<string, string>();
    for (const c of caveats) {
      const kind = kindOf.get(low(typeof c?.enforcer === 'string' ? c.enforcer : ''));
      if (!kind || seen.has(kind) || typeof c.terms !== 'string') return false; // not a kind the definition lists
      seen.set(kind, c.terms);
    }
    if (OVERSIGHT_DELEGATION.caveats.some((r) => r.required && !seen.has(r.kind))) return false;
    try {
      const targets = decodeAllowedTargetsTerms(seen.get('allowedTargets') as Addr).map((t) => low(t));
      if (!targets.length || !required.every((t) => targets.includes(t)) || !targets.every((t) => permitted.has(t))) return false;
      const window = seen.get('timestamp');
      if (window !== undefined) {
        const { validAfter, validUntil } = decodeTimestampTerms(window as Addr);
        const now = BigInt(Math.floor(domain.now ? domain.now() : Date.now() / 1000));
        if (now < validAfter || now > validUntil) return false;
      }
      const value = seen.get('value');
      if (value !== undefined && (!/^0x[0-9a-fA-F]{64}$/.test(value) || BigInt(value) !== 0n)) return false;
    } catch {
      return false;
    }
    return true;
  };

  return async ({ org, person, wire }) => {
    const w = wire as { signature?: unknown; caveats?: unknown; delegator?: string; delegate?: string; salt?: unknown } | null | undefined;
    if (!w?.signature || !Array.isArray(w.caveats)) return false;
    if (!isAddr(low(org)) || !isAddr(low(person))) return false;
    if (low(w.delegator) !== low(org) || low(w.delegate) !== low(person)) return false;
    if (!isOversightDelegation(w.caveats)) return false;
    // A record in someone's vault is data, not a promise of a well-formed delegation: hashing malformed input throws.
    try {
      hashDelegation({ ...(w as object), salt: BigInt(w.salt as string) } as never, domain.chainId, (domain.delegationManager ?? '') as Addr);
    } catch {
      return false;
    }
    return true;
  };
}
