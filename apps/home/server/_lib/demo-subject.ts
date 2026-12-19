// Spec 448 §D. Recheck every signed demo bearer against this estate's current
// roster. A roster hint or an old successful sign-in never establishes custody.
import type { Address } from 'viem';
import { CHAIN_ID } from '../../src/lib/chain';
import { demoCustodianAddress, demoPersonaMaySign, demoPersonasEnabled, listDemoPersonas } from './demo-custody';
import { DEMO_MARK } from './demo-provenance';
import { credentialCustodies } from './session-custody';
import type { Env } from './server-broker';

type Verified = {
  sub?: unknown;
  canonical_agent_id?: unknown;
  made_by?: unknown;
  principal?: { kind?: unknown; madeBy?: unknown; id?: unknown };
};

/** Call only after verifying the signed payload, including issuer and audience.
 * A Home session identifies the precise wallet. A relying ID token carries only
 * the demo mark, so require a currently eligible persona for its exact subject. */
export async function demoSubjectAllowed(env: Env, verified: Verified, kind: 'session' | 'id-token'): Promise<boolean> {
  const principal = verified.principal;
  const marked = principal?.madeBy === DEMO_MARK || verified.made_by === DEMO_MARK;
  const wallet = principal?.kind === 'siwe-eoa' && typeof principal.id === 'string' ? principal.id.toLowerCase() : null;
  if (!marked && (!wallet || !demoPersonasEnabled(env))) return true;
  try {
    if (!demoPersonasEnabled(env)) return false;
    const roster = listDemoPersonas(env);
    const byKey = (address: string) => roster.filter(p => demoCustodianAddress(p).toLowerCase() === address);
    // A legacy session for a known demo key must sign in again with provenance.
    if (!marked) return wallet !== null && byKey(wallet).length === 0;
    if (typeof verified.sub !== 'string' ||
        (verified.canonical_agent_id !== undefined && verified.canonical_agent_id !== verified.sub)) return false;
    const match = /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(verified.sub);
    if (!match || match[1] !== String(CHAIN_ID)) return false;
    const subject = match[2]!.toLowerCase() as Address;
    const self = roster.find(p => p.sa.toLowerCase() === subject);
    if (self && !demoPersonaMaySign(env, self)) return false;
    let candidates = roster;
    if (kind === 'session') {
      if (principal?.madeBy !== DEMO_MARK || !wallet) return false;
      candidates = byKey(wallet);
    }
    if (self && candidates.includes(self)) return true;
    // Hints can order the reads, but never authorize an account.
    const eligible = candidates.filter(p => demoPersonaMaySign(env, p));
    const hinted = (p: typeof eligible[number]) => p.custodies?.some(c => c.sa?.toLowerCase() === subject);
    const ordered = [...eligible.filter(hinted), ...eligible.filter(p => !hinted(p))];
    const keys = new Set(ordered.map(p => demoCustodianAddress(p) as Address));
    for (const address of keys) {
      if (await credentialCustodies(env, subject, { kind: 'eoa', address })) return true;
    }
  } catch {
    // Malformed roster or unavailable custody read.
  }
  return false;
}
