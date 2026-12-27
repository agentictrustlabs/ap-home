// THE RUN ITSELF USES THE LEDGER'S SLOT. The slot (`mandate-use-ledger.ts`), the loop's machine and the Home's answer were
// each tested, but the verifier `runUnderMandate` hands the loop carried `verify` alone, so no step of a real run was
// ever counted: a send whose response was lost ended `failed`, and the same ask under the same mandate sent it again.
// Real: `runUnderMandate`, the harness verifier over a signed plan-bound mandate, the audit gate, the loop, the ledger's
// contract (in memory). Stand-ins: the chain reads (all "fine") and the messenger.
import { describe, it, expect } from 'vitest';
import { ROOT_AUTHORITY, CAPABILITY_RAR_TYPE, buildDigestBindingCaveat, capabilityHandler, createMemoryMandateUseLedger, intentDigest, registerDefaultSubsetHandlers, type Delegation, type EnforcerAddresses, type MandateUseLedger } from '@agenticprimitives/delegation';
import type { Address, Hex } from '@agenticprimitives/types';
import { harnessEnforcers, runUnderMandate, type HarnessDeps, type HarnessEnv } from '../src/harness-run.js';
import { observedActReads } from './helpers/observed-chain.js';
registerDefaultSubsetHandlers();

const PERSON = '0x00000000000000000000000000000000000000aa' as Address;
const ALICE = '0x00000000000000000000000000000000000000cc' as Address;
const HARNESS = '0x00000000000000000000000000000000000000dd' as Address;
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const env = {
  CHAIN_ID: '34348', DELEGATION_MANAGER: addr(0xd00), UNIVERSAL_SIGNATURE_VALIDATOR: addr(0xd01), HARNESS_AGENT_SA: HARNESS,
  DIGEST_BINDING_ENFORCER: addr(0xe01), TIMESTAMP_ENFORCER: addr(0xe02), ALLOWED_TARGETS_ENFORCER: addr(0xe03),
  ALLOWED_METHODS_ENFORCER: addr(0xe04), VALUE_ENFORCER: addr(0xe05), PAYMENT_ENFORCER: addr(0xe06),
} as unknown as HarnessEnv;
const intent = { goal: 'send alice a message: hello' };
const plan = { steps: [{ id: 's0', toolId: 'messaging.direct.send', args: { recipient: ALICE, sender: PERSON, message: 'hello' } }] };

function world() {
  let sent = 0; const at = { lost: true };
  const ledger: MandateUseLedger = createMemoryMandateUseLedger();
  const deps = {
    audit: { write: async () => undefined }, decisionAudit: { write: async () => ({ stored: true as const }) }, mandateUses: ledger,
    authorityReads: observedActReads({ isValidSig: () => true }, { CHAIN_ID: '34348', DELEGATION_MANAGER: addr(0xd00) as never, UNIVERSAL_SIGNATURE_VALIDATOR: addr(0xd01) as never }),
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'isRevoked' ? false : true),
    sendDirectMessage: async () => { sent++; if (at.lost) throw new Error('fetch failed: the connection closed before the answer'); return { ok: true, messageId: 'm1' }; },
  } as unknown as HarnessDeps;
  const run = async (more: object = {}) => (await runUnderMandate(env, deps, { intent, plan, runRef: 'run-1', person: PERSON, session: 'session', addressee: PERSON, mcpInvoke: async () => { throw new Error('not wired'); }, ...more } as never)).result;
  return { at, run, sent: () => sent };
}
/** What her Home signs: the step the run parked on, bound to the plan digest it handed back. */
async function mandateFor(w: ReturnType<typeof world>): Promise<Delegation> {
  const asked = await w.run();
  expect(asked.outcome, asked.error).toBe('authority-required');
  const E = harnessEnforcers(env) as unknown as EnforcerAddresses;
  const req = { type: CAPABILITY_RAR_TYPE, actions: ['messaging.direct.send'], locations: [ALICE], intentDigest: intentDigest(intent), validUntil: Math.floor(Date.now() / 1000) + 600 };
  return { delegator: PERSON, delegate: HARNESS, authority: ROOT_AUTHORITY, salt: 7n, signature: `0x${'11'.repeat(65)}` as Hex,
    caveats: [...capabilityHandler.toCaveats(req as never, E), buildDigestBindingCaveat(E.digestBinding, 'intent', req.intentDigest), buildDigestBindingCaveat(E.digestBinding, 'plan', asked.planDigest as Hex)] } as Delegation;
}

describe('a mandated act whose response is lost', () => {
  it('parks for her; the same mandate never sends it again on its own; her `present` finishes the run', async () => {
    const w = world(); const presented = await mandateFor(w);
    const lost = await w.run({ presented });
    expect(w.sent(), lost.error).toBe(1);
    expect(lost.outcome).toBe('suspended');
    expect(lost.prompt?.kind).toBe('effect-uncertain');
    w.at.lost = false;
    const again = await w.run({ presented }); // a retry, a double click, a second surface
    expect(again.prompt?.kind).toBe('effect-uncertain');
    expect(w.sent()).toBe(1);
    const done = await w.run({ presented, supplied: [{ stepRef: 's0', effect: 'present', answers: (lost.prompt as { uncertainty: string }).uncertainty }] });
    expect(done.outcome, done.error).toBe('completed');
    expect(w.sent()).toBe(1);
  });
  it('her `absent` sends it once more', async () => {
    const w = world(); const presented = await mandateFor(w);
    const lost = await w.run({ presented }); w.at.lost = false;
    const done = await w.run({ presented, supplied: [{ stepRef: 's0', effect: 'absent', answers: (lost.prompt as { uncertainty: string }).uncertainty }] });
    expect(done.outcome, done.error).toBe('completed');
    expect(w.sent()).toBe(2);
  });
  it('the ordinary twin: an answered send completes, and the same mandate does not send it twice', async () => {
    const w = world(); w.at.lost = false; const presented = await mandateFor(w);
    expect((await w.run({ presented })).outcome).toBe('completed');
    await w.run({ presented });
    expect(w.sent()).toBe(1);
  });
});
