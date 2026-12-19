// Spec 448 §D. Recheck every signed demo bearer against this estate's current
// roster. A roster hint or an old successful sign-in never establishes custody.
import type { Address } from 'viem';
import { CHAIN_ID } from '../../src/lib/chain';
import { demoCustodianAddress, demoPersonaMaySign, demoPersonasEnabled, listDemoPersonas, type DemoPersona } from './demo-custody';
import { DEMO_MARK } from './demo-provenance';
import { credentialCustodies } from './session-custody';
import type { Env } from './server-broker';

type Verified = {
  sub?: unknown;
  canonical_agent_id?: unknown;
  made_by?: unknown;
  demo_custodian?: unknown;
  principal?: { kind?: unknown; madeBy?: unknown; id?: unknown };
};

/** Recheck the person's own custody even when acting for an organization. A
 * retired demo key may still be listed on that second account. No result is
 * shared across requests. A missing or unreadable account cannot authorize. */
export async function personaMayBe(env: Env, persona: DemoPersona, account: string): Promise<boolean> {
  if (!demoPersonaMaySign(env, persona) || !/^0x[0-9a-f]{40}$/i.test(account)) return false;
  const credential = { kind: 'eoa', address: demoCustodianAddress(persona) as Address } as const;
  const subject = account.toLowerCase() as Address;
  if (!(await credentialCustodies(env, subject, credential))) return false;
  return subject === persona.sa.toLowerCase() || credentialCustodies(env, persona.sa as Address, credential);
}

/** Call only after verifying the signed payload, including issuer and audience.
 * Check the exact wallet on sessions and bound ID tokens. Older marked ID
 * tokens identify only the subject, so check its current eligible custodian. */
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
    } else if (verified.demo_custodian !== undefined) {
      if (typeof verified.demo_custodian !== 'string' || !/^0x[0-9a-f]{40}$/i.test(verified.demo_custodian)) return false;
      candidates = byKey(verified.demo_custodian.toLowerCase());
    } else if (self) {
      candidates = [self];
    }
    // Hints can order the reads, but never authorize an account.
    const hinted = (p: DemoPersona) => p === self || p.custodies?.some(c => c.sa?.toLowerCase() === subject);
    const ordered = [...candidates.filter(hinted), ...candidates.filter(p => !hinted(p))];
    for (const persona of ordered) {
      if (await personaMayBe(env, persona, subject)) return true;
    }
  } catch {
    // Malformed roster or unavailable custody read.
  }
  return false;
}
