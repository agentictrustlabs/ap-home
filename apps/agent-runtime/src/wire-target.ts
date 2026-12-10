// WHICH AGENT A SESSION WIRE IS CHECKED AGAINST (spec 445 RUN-9). `checkSessionWireShape` now REQUIRES the verifier's own
// agent as `target`: a wire is a credential only at the host it names. At a GATE that is the receiving agent. At STORE
// time (a ceremony keeping a wire for later) there is no single receiver — the wire will be presented at each agent it
// names — so the check asks the only question that can be asked then: does it name SOME target? The first one it names
// is handed over as `target`; a wire that names none gets the fallback, which it cannot match, so it is refused in the
// package's own words ("minted for another target"). The gate re-checks at every presentation against the real host.
import { decodeAllowedTargetsTerms } from '@agenticprimitives/a2a';
import type { Address, Hex } from 'viem';

/** The first agent the wire's allowedTargets caveat names, or `fallback` when it names none / cannot be read. */
export function namedTargetOr(
  wire: { caveats?: ReadonlyArray<{ enforcer?: string; terms?: string }> } | null | undefined,
  allowedTargetsEnforcer: string,
  fallback: string,
): Address {
  const cav = (wire?.caveats ?? []).find((c) => (c.enforcer ?? '').toLowerCase() === allowedTargetsEnforcer.toLowerCase());
  if (cav?.terms) { try { const t = decodeAllowedTargetsTerms(cav.terms as Hex)[0]; if (t) return t as Address; } catch { /* undecodable ⇒ the fallback, which refuses */ } }
  return fallback as Address;
}

/** The enforcer address, or '' when unset (the package then refuses: "the verifier has no allowedTargets enforcer"). */
export const enforcerOrEmpty = (v: string | undefined): string => /^0x[0-9a-fA-F]{40}$/.test(v ?? '') ? v!.toLowerCase() : '';

/**
 * THE TARGET A MESSAGING WIRE IS CHECKED AGAINST AT A RECIPIENT'S GATE. A wire that names this agent is checked against
 * this agent (RUN-9, unchanged). A messaging wire may instead name a CLASS (spec 341 §5.1c: the naming registry for
 * named-to-named, an organization for its current members), exactly as its transport grant does; the gate already
 * admits the transport grant by class, and then refused the message's own signature because the signing wire did not
 * spell out the recipient, so no class-scoped message could ever be delivered. When `covers` (the same resolver the
 * transport grant is judged by, asked about ONE named target) says a target the wire names covers this agent, that
 * target is handed to the shape check. Anything else returns this agent, which a wire for another host cannot match.
 */
export async function messagingWireTarget(
  wire: { caveats?: ReadonlyArray<{ enforcer?: string; terms?: string }> } | null | undefined,
  allowedTargetsEnforcer: string,
  agent: string,
  covers: (target: string) => Promise<boolean>,
): Promise<Address> {
  const cav = (wire?.caveats ?? []).find((c) => (c.enforcer ?? '').toLowerCase() === allowedTargetsEnforcer.toLowerCase());
  if (!cav?.terms) return agent as Address;
  let targets: string[];
  try { targets = decodeAllowedTargetsTerms(cav.terms as Hex).map((t) => t.toLowerCase()); } catch { return agent as Address; }
  if (targets.includes(agent.toLowerCase())) return agent as Address;
  for (const t of [...new Set(targets)].slice(0, 5)) {
    if (await covers(t).catch(() => false)) return t as Address;
  }
  return agent as Address;
}
