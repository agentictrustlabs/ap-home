// Deploy record 2026-12-03 (alice-empty-ask-reply.md): alice's Home session leaf (12 h) had lapsed, so her agent could not
// read her pinned playbook (`archetype.assignment` → `session_leaf_required`) and ran as the BARE assistant, answering
// "You have no treasury to be paying from" — a plausible falsehood. Now the turn is REFUSED, before planning, with a reason
// she can act on ("your Home session needs renewing — open your Home"). Any other unreadable reason is unchanged.
// Real: `runUnderMandate`, `subjectRecordReader` (with its one retry), the playbook loader. Stand-in: the vault status port.
import { describe, it, expect } from 'vitest';
import type { Address } from '@agenticprimitives/types';
import { runUnderMandate, SessionLeafLapsedError, SESSION_LEAF_LAPSED_WORDS, isSessionLeafLapse, type HarnessDeps, type HarnessEnv } from '../src/harness-run.js';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const env = {
  CHAIN_ID: '34348', DELEGATION_MANAGER: addr(0xd00), UNIVERSAL_SIGNATURE_VALIDATOR: addr(0xd01), HARNESS_AGENT_SA: addr(0xdd),
  DIGEST_BINDING_ENFORCER: addr(0xe01), TIMESTAMP_ENFORCER: addr(0xe02), ALLOWED_TARGETS_ENFORCER: addr(0xe03),
  ALLOWED_METHODS_ENFORCER: addr(0xe04), VALUE_ENFORCER: addr(0xe05), PAYMENT_ENFORCER: addr(0xe06),
} as unknown as HarnessEnv;
// The reason the live vault gave on 2026-12-03, verbatim.
const LAPSED = 'session_leaf_required — interactions vault access needs a re-enable to custody the DEL-001 session leaf (server-mint retired — CRIT-2)';

function depsReading(answer: (recordType: string) => { ok: boolean; data?: unknown; error?: string; needsEnable?: boolean }): { deps: HarnessDeps; reads: string[] } {
  const reads: string[] = [];
  const deps = {
    audit: { write: async () => undefined },
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isRevoked' ? false : true),
    readSubjectRecordStatus: async (_s: string, recordType: string) => { reads.push(recordType); return answer(recordType); },
    readSubjectRecord: async () => null,
  } as unknown as HarnessDeps;
  return { deps, reads };
}
const ask = (deps: HarnessDeps, person: Address) => runUnderMandate(env, deps, {
  intent: { goal: 'pay bob 1 dollar' }, person, session: 'session', addressee: person,
  mcpInvoke: async () => { throw new Error('not wired'); },
} as never);

describe('a lapsed Home session leaf refuses the Ask in words — never the bare assistant', () => {
  it('the playbook unreadable for session_leaf_required ⇒ SessionLeafLapsedError, before any plan, saying "open your Home"', async () => {
    const { deps, reads } = depsReading((rt) => (rt === 'archetype.assignment' ? { ok: false, error: LAPSED } : { ok: true, data: null }));
    const err = await ask(deps, addr(0xa11ce)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SessionLeafLapsedError);
    expect((err as Error).message).toBe(SESSION_LEAF_LAPSED_WORDS);
    expect((err as Error).message).toMatch(/Home session needs renewing — open your Home/);
    expect((err as SessionLeafLapsedError).code).toBe('session_leaf_required');
    // The reader tried the record twice (one bounded retry) and then refused; the leaf's reason is carried.
    expect(reads.filter((r) => r === 'archetype.assignment').length).toBe(2);
    expect((err as SessionLeafLapsedError).detail).toBe(LAPSED);
  });
  it('NEGATIVE TWIN: the playbook unreadable for another reason (a transient MCP failure) does NOT raise the session refusal', async () => {
    const { deps } = depsReading((rt) => (rt === 'archetype.assignment' ? { ok: false, error: 'MCP 502 from the vault' } : { ok: true, data: null }));
    const err = await ask(deps, addr(0xb0b)).then(() => null, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(SessionLeafLapsedError);
  });
  it('NEGATIVE TWIN: no playbook at all (the record is absent) runs as before — absent is not a lapsed session', async () => {
    const { deps } = depsReading(() => ({ ok: true, data: null }));
    const err = await ask(deps, addr(0xca401)).then(() => null, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(SessionLeafLapsedError);
  });
  it('the classifier names only the lapsed-leaf reason', () => {
    expect(isSessionLeafLapse(LAPSED)).toBe(true);
    expect(isSessionLeafLapse('storage is not enabled for this agent')).toBe(false);
    expect(isSessionLeafLapse('not_a_session_leaf_required_thing')).toBe(false);
  });
});
