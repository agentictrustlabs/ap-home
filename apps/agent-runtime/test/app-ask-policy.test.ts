import { describe, expect, it } from 'vitest';
import { appAskAllowed, appMayInvoke } from '../src/app-ask-policy.js';

describe('verified client asks', () => {
  const read = { toolId: 'discovery.agent.inspect', args: { agent: 'one.example' } };
  it('permits questions and one fixed discovery step', () => {
    expect(appAskAllowed({ message: 'find a library' })).toBe(true);
    expect(appAskAllowed({ plan: { steps: [read] } })).toBe(true);
  });
  it('holds plans, mixed credentials and confirmations for Home', () => {
    for (const extra of [{ session: 's' }, { supplied: [{ confirmed: true }] }, { presented: [] },
      { standingApprovals: [] }, { plan: { steps: [read, read] } }, { plan: { steps: [{ ...read, executor: 'remote' }] } },
      { plan: { steps: [{ toolId: 'library.file.visibility', args: {} }] } }]) {
      expect(appAskAllowed({ message: 'question', ...extra })).toBe(false);
    }
  });
  it('refuses an unoffered tool, a handoff and any step outside the read offer', () => {
    const offered = new Set([read.toolId]);
    expect(appMayInvoke(read.toolId, offered)).toBe(true);
    expect(appMayInvoke(read.toolId, offered, 'remote')).toBe(false);
    expect(appMayInvoke('library.file.visibility', offered)).toBe(false);
  });
});

it('offers a connected run real reads while withholding personal writes and executor handoffs', async () => {
  const { runUnderMandate } = await import('../src/harness-run.js');
  const person = '0x1111111111111111111111111111111111111111' as const;
  const deps = { audit: { write: async () => undefined }, decisionAudit: null, readContract: async () => true,
    readSubjectRecordStatus: async () => ({ ok: true, data: null }), readSubjectRecord: async () => null } as never;
  const output = await runUnderMandate({ CHAIN_ID: '123', HARNESS_AGENT_SA: person, DELEGATION_MANAGER: person, UNIVERSAL_SIGNATURE_VALIDATOR: person, DIGEST_BINDING_ENFORCER: person, TIMESTAMP_ENFORCER: person, ALLOWED_TARGETS_ENFORCER: person, ALLOWED_METHODS_ENFORCER: person, VALUE_ENFORCER: person, PAYMENT_ENFORCER: person } as never, deps, {
    intent: { goal: 'read my profile' }, person, addressee: person, appReadOnly: true,
    mcpInvoke: async () => { throw new Error('no connector execution'); },
  } as never);
  const offer = output.tools.map(t => t.id);
  expect(offer.length).toBeGreaterThan(0);
  expect(output.tools.every(t => !t.capability)).toBe(true);
  expect(offer).not.toContain('library.file.visibility');
  expect(offer).not.toContain('person.memory.remember');
});
