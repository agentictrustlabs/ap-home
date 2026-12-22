// A fictional venue uses references, controlled terms and alternative document formats.
import { describe, it, expect } from 'vitest';
import { skillApplyInvoker } from '../src/skill-apply.js';

const CLS = 'https://skills.demo/venue#SetupChecklist';
const answerWith = (block: string) => `# Playbook\n\nRoom preparation.\n\n${block}`;
const BLOCK = '```record\n[{"@type":"' + CLS + '","label":"Setup","roomType":"studio"}]\n```';

function invoker(answer: string, recordsFor?: () => Array<{ iri: string; label: string; requiredFields: string[] }>) {
  return skillApplyInvoker({
    call: async () => ({ answer }),
    sources: { t: { skillId: 'skill:venue/opening-checklist', version: '0.3.0', contractDigest: 'sha256:abc' } },
    readSkill: async () => ({ body: '…the body…', commitment: 'sha256:abc' }) as never,
    ...(recordsFor ? { recordsFor } : {}),
  });
}

describe('a record block is read off every answer', () => {
  it('with no ask from the harness, a body-stated block still yields records and leaves the prose', async () => {
    const r = (await invoker(answerWith(BLOCK))('t', { question: 'make a room checklist' })) as { answer: string; records?: Array<{ class: string; record: Record<string, unknown> }>; recordsAsked?: string[]; recordError?: string };
    expect(r.records).toEqual([{ class: CLS, record: { label: 'Setup', roomType: 'studio' } }]);
    expect(r.answer).toBe('# Playbook\n\nRoom preparation.');
    expect(r.recordsAsked).toBeUndefined();
    expect(r.recordError).toBeUndefined();
  });
  it('with no ask and no block, the answer is untouched and nothing is said', async () => {
    const r = (await invoker('# Playbook\n\nRoom preparation.')('t', { question: 'q' })) as { answer: string; records?: unknown; recordError?: string };
    expect(r.answer).toBe('# Playbook\n\nRoom preparation.');
    expect(r.records).toBeUndefined();
    expect(r.recordError).toBeUndefined();
  });
  it('with the ask and no block, the miss is named', async () => {
    const r = (await invoker('# Playbook', () => [{ iri: CLS, label: 'Setup Checklist', requiredFields: ['roomType'] }])('t', { question: 'q' })) as { recordsAsked?: string[]; recordError?: string };
    expect(r.recordsAsked).toEqual([CLS]);
    expect(r.recordError).toBe('the answer carried no record block');
  });
});
