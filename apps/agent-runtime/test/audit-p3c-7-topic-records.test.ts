// Negative twin for audit 2026-12-02 P3c-7: a mention's words chose which of the organization's records the topic reply
// read, and the reply went to the topic's audience. The reply now reads only what every member is already granted.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { discussionRecordReader } from '../src/a2a-task-do.js';

describe('a topic reply reads only records its audience may read (audit P3c-7)', () => {
  it('an organization-private record is not read; the profile is', async () => {
    const reads: string[] = [];
    const r = discussionRecordReader(async (rt: string) => { reads.push(rt); return { ok: true, data: 'SECRET' } as { ok: boolean; data?: unknown }; });
    expect((await r('finance.ledger')).ok).toBe(false);
    expect(reads).toEqual([]);
    expect((await r('org.profile')).ok).toBe(true);
  });
});
