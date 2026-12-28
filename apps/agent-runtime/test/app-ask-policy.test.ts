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

describe('a step an app was registered for', async () => {
  const { appGrantedStep } = await import('../src/app-ask-policy.js');
  const delegate = '0x' + '1'.repeat(40), person = '0x' + '2'.repeat(40);
  const declared = JSON.stringify({ [delegate]: ['person.church.home.save', 'faith-collaboration'] });
  const step = { id: 's1', toolId: 'person.church.home.save', args: { churches: '[]' } };
  const ask = { method: 'harness.ask', nonce: 'n', addressee: person, message: 'keep my church', rowsOnly: true, plan: { steps: [step] } };
  it('admits that one step, for that key, on the person\'s own agent', () => {
    expect(appGrantedStep(ask, { delegate, person }, declared)).toBe('person.church.home.save');
  });
  it('refuses another key, another agent, another step, two steps, a handoff and anything pre-approved', () => {
    const at = { delegate, person };
    expect(appGrantedStep(ask, { delegate: person, person }, declared)).toBeNull();
    expect(appGrantedStep(ask, at, undefined)).toBeNull();
    expect(appGrantedStep(ask, at, 'not json')).toBeNull();
    expect(appGrantedStep({ ...ask, addressee: delegate }, at, declared)).toBeNull();
    for (const steps of [[], [step, step], [{ ...step, toolId: 'treasury.payment.create' }], [{ ...step, executor: person }], [{ ...step, args: { a: { b: 1 } } }], [{ ...step, toolId: 'faith-collaboration' }]])
      expect(appGrantedStep({ ...ask, plan: { steps } }, at, declared)).toBeNull();
    for (const extra of [{ session: 's' }, { presented: [] }, { supplied: [] }, { runRef: 'r' }, { standingApprovals: [] }, { faithCollaboration: {} }])
      expect(appGrantedStep({ ...ask, ...extra }, at, declared)).toBeNull();
  });
  it('holds a Library step to the folder it was registered for', async () => {
    const { confineToFolder } = await import('../src/app-ask-policy.js');
    const at = { delegate, person }, lib = JSON.stringify({ [delegate]: ['library.file.save@seed-bible', 'library.file.read@seed-bible'] });
    const save = (args: Record<string, unknown>) => ({ ...ask, plan: { steps: [{ toolId: 'library.file.save', args: { name: 'JHN.3.jsonld', text: '{}', ...args } }] } });
    expect(appGrantedStep(save({ folder: 'seed-bible' }), at, lib)).toBe('library.file.save');
    expect(appGrantedStep(save({ folder: 'seed-bible/highlights', accessPolicy: 'private' }), at, lib)).toBe('library.file.save');
    for (const args of [{}, { folder: '' }, { folder: 'field' }, { folder: 'seed-bible-2' }, { folder: '/seed-bible' }, { folder: 'seed-bible/../field' }, { folder: 'seed-bible//x' }, { folder: 'seed-bible', accessPolicy: 'public' }])
      expect(appGrantedStep(save(args), at, lib), JSON.stringify(args)).toBeNull();
    expect(appGrantedStep({ ...save({ folder: 'seed-bible' }), background: true }, at, lib)).toBeNull();
    expect(appGrantedStep({ ...ask, background: true, plan: { steps: [{ toolId: 'library.file.read', args: { folder: 'seed-bible', name: 'a' } }] } }, at, lib)).toBe('library.file.read');
    const body = save({ folder: 'seed-bible', id: 'someone-elses-doc' });
    confineToFolder(body, 'library.file.save');
    expect(body.plan.steps[0]!.args).toEqual({ name: 'JHN.3.jsonld', text: '{}', folder: 'seed-bible' });
  });
});
