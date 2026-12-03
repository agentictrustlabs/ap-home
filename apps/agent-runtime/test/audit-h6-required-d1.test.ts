// Negative twin for audit 2026-12-02 H-6 (rule 7) in the runtime: the only D1 audit sink swallowed every failure, so a
// fail-hard composition over it resolved when nothing was stored. The required form rejects.
import { describe, it, expect } from 'vitest';
import { composeFailHardSinks, isRequiredAuditSink } from '@agenticprimitives/audit';
import { createRequiredD1AuditSink, createD1AuditSink } from '../src/audit-d1.js';

const db = (run: () => Promise<unknown>) => ({ prepare: () => ({ bind: () => ({ run }) }) }) as unknown as D1Database;
const event = { id: 'e1', timestamp: '2026-12-02T00:00:00Z', action: 'interactions.messaging.send', outcome: 'success' } as never;

describe('a required audit sink rejects when nothing was stored (audit H-6)', () => {
  it('a failed insert, or one that stored no row, rejects through a fail-hard composition', async () => {
    await expect(composeFailHardSinks(createRequiredD1AuditSink(db(async () => { throw new Error('D1 down'); }))).write(event)).rejects.toThrow();
    await expect(composeFailHardSinks(createRequiredD1AuditSink(db(async () => ({ success: true, meta: { changes: 0 } })))).write(event)).rejects.toThrow(/not stored/);
    await expect(composeFailHardSinks(createRequiredD1AuditSink(db(async () => ({ success: true, meta: { changes: 1 } })))).write(event)).resolves.toEqual({ stored: true });
  });
  it('NEGATIVE TWIN (pin bump): the best-effort form is refused as the only sink of a fail-hard composition; the required one is accepted', () => {
    expect(() => composeFailHardSinks(createD1AuditSink(db(async () => ({ success: true, meta: { changes: 1 } }))))).toThrow(TypeError);
    expect(isRequiredAuditSink(createRequiredD1AuditSink(db(async () => ({}))))).toBe(true);
  });
  it('the best-effort form never rejects (it is telemetry, and says so)', async () => {
    await expect(createD1AuditSink(db(async () => { throw new Error('D1 down'); })).write(event)).resolves.toBeUndefined();
  });
});
