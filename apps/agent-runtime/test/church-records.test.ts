// A church's steward keeps the church's records through its own agent. Nobody else is asked for that permission.
import { describe, it, expect } from 'vitest';
import { APP_CHURCH_RECORD_SCOPES, INTERACTIONS_GRANT_SCOPES, stewardWritableRecord } from '@ap-home/shared';

describe('church records', () => {
  it('a steward writes the church records, and not what belongs to other people', () => {
    for (const r of ['church.sermon:msg_1', 'church.room:nursery', 'church.group:a', 'church.sermon-insight:x', 'faith.church-profile:current']) expect(stewardWritableRecord(r), r).toBe(true);
    for (const r of ['church.checkin:1', 'faith.journey:1', 'church.checkin-room-ledger:1', 'church.group-share:0xabc', 'church.conversation:0xabc:1', 'church.sermon:', 'church.*', 'churches.sermon:1']) expect(stewardWritableRecord(r), r).toBe(false);
  });
  it('the grant every person and organization signs does not name writing them', () => {
    const writes = INTERACTIONS_GRANT_SCOPES.filter((g) => g.ops.includes('write')).flatMap((g) => g.resources);
    expect(writes.filter((r) => (APP_CHURCH_RECORD_SCOPES as string[]).includes(r))).toEqual([]);
  });
});
