// A required audit that could not be stored refuses the sensitive read (audit H-6 / P1-home-vault-4; spec 448 rule 7).
//
// `recordRequiredRelease` is the gate `readSensitive` runs before it decrypts: its `false` is the only thing that stops
// the decrypt. It composes the durable D1 sink fail-hard; the sink used to swallow its own insert error, so a full or
// failing database made the gate answer `true` and the read went ahead with no `key_release.approved` row.
import { describe, it, expect, vi } from 'vitest';
import { createD1AuditSink } from '../src/db.js';
import { buildEvent, isRequiredAuditSink, assertRequiredSinkRejectsWhenBackendFails, composeFailHardSinks, createConsoleAuditSink, createPiiGuardrailSink } from '@agenticprimitives/audit';
import { migratedD1, d1Available } from './support/d1.js';

const failingD1 = { prepare() { throw new Error('D1_ERROR: Exceeded maximum DB size'); } } as unknown as D1Database;
const event = () => buildEvent({ action: 'key_release.approved', outcome: 'success', actor: { type: 'service', id: '0xowner' }, subject: { type: 'vault-object', id: '0xowner:person-pii' } });

describe('a required audit fails closed (audit H-6)', () => {
  it('the D1 sink rejects when the insert fails (audit H-6)', async () => {
    await expect(createD1AuditSink(failingD1).write(event())).rejects.toThrow(/maximum DB size/);
  });

  it('NEGATIVE TWIN (audit H-6, pin bump): an insert D1 did not count is not stored — the required sink rejects', async () => {
    const uncounted = { prepare: () => ({ bind: () => ({ run: async () => ({ success: true, meta: { changes: 0 } }) }) }) } as unknown as D1Database;
    await expect(createD1AuditSink(uncounted).write(event())).rejects.toThrow(/not stored/);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    const { recordRequiredRelease } = await import('../src/index.js');
    expect(await recordRequiredRelease({ DB: uncounted } as never, 'c0', { principal: '0xowner', resource: 'person-pii', servedBy: 't', classification: 'pii.sensitive' })).toBe(false);
    quiet.mockRestore();
  });

  it.each([
    ['missing status', { meta: { changes: 1 } }],
    ['negative status', { success: false, meta: { changes: 1 } }],
    ['non-boolean status', { success: 'true', meta: { changes: 1 } }],
    ['missing row count', { success: true, meta: {} }],
    ['unexpected row count', { success: true, meta: { changes: 2 } }],
  ])('requires an affirmative D1 acknowledgement and one changed row (%s)', async (_label, result) => {
    const db = { prepare: () => ({ bind: () => ({ run: async () => result }) }) } as unknown as D1Database;
    await expect(createD1AuditSink(db).write(event())).rejects.toThrow(/not stored/);
  });

  it('the D1 sink is a REQUIRED sink by the package contract, and the vault\'s fail-hard composition accepts it', async () => {
    expect(isRequiredAuditSink(createD1AuditSink(failingD1))).toBe(true);
    await assertRequiredSinkRejectsWhenBackendFails(createD1AuditSink(failingD1));
    expect(() => composeFailHardSinks(createPiiGuardrailSink(createD1AuditSink(failingD1), { mode: 'redact' }), createConsoleAuditSink({ prefix: 't' }))).not.toThrow();
  });

  it('recordRequiredRelease answers false when nothing could be stored — the decrypt is refused (audit H-6)', async () => {
    vi.resetModules();
    const { recordRequiredRelease } = await import('../src/index.js');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await recordRequiredRelease({ DB: failingD1 } as never, 'c1', { principal: '0xowner', resource: 'person-pii', servedBy: 't', classification: 'pii.sensitive' });
    quiet.mockRestore();
    expect(ok).toBe(false);
  });

  it.skipIf(!d1Available)('and answers true, with the row stored, when the insert succeeds', async () => {
    vi.resetModules();
    const { recordRequiredRelease } = await import('../src/index.js');
    const { db, sqlite } = migratedD1();
    expect(await recordRequiredRelease({ DB: db } as never, 'c2', { principal: '0xowner', resource: 'person-pii', servedBy: 't', classification: 'pii.sensitive' })).toBe(true);
    expect((sqlite.prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'key_release.approved'`).get() as { n: number }).n).toBe(1);
  });
});
