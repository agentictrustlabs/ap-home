import { describe, expect, it, vi } from 'vitest';
import {
  businessOperation,
  studioPublicOperations,
  studioSkillsFor,
  type StudioBinding,
  type StudioOperation,
} from '../src/studio-operations';
import { calendarCapability, studioProfileKey, studioProfileId, studioLedgerKey } from '../src/studio-calendar';
import { upsertEntry, recordOf } from '../src/library-tools';

const org = '0x' + 'a'.repeat(40),
  person = '0x' + '1'.repeat(40);
const op: StudioOperation = {
  org,
  person,
  role: 'steward',
  capability: calendarCapability,
  args: { business: org },
};
const text = JSON.stringify({
  '@id': 'did:pkh:eip155:34348:' + org + '#studio-profile',
  '@type': 'https://example.org/wanderwell/ontology#ActivityProviderProfile',
  name: 'Gîte 🌿',
});
const noGeneric = () => {
  throw Error('unexpected individual record read or write');
};
async function fixture() {
  const entry = await upsertEntry([], {
    id: studioProfileId,
    kind: 'json-ld',
    name: 'Business profile.jsonld',
    accessPolicy: 'private',
    text,
  });
  const { bytesB64, ...catalogEntry } = entry;
  const artifact = recordOf(entry);
  const ledger = { version: 7, privateHash: 'sensitive-proof' };
  const records: Record<string, unknown> = {
    'content.catalog': [catalogEntry],
    [studioProfileKey]: artifact,
    [studioLedgerKey]: ledger,
  };
  const desk = { version: 7, bookings: [{ id: 'booking' }], signIns: [] };
  const binding = { execute: vi.fn(async () => ({ ok: true, result: desk })) };
  const send = async (
    recordsOverride = records,
    input = op,
    service: StudioBinding | undefined = binding,
    owner = org,
  ) => {
    const batch = vi.fn(async () => Response.json({ ok: true, owner, records: recordsOverride }));
    const result = await businessOperation(input, service, noGeneric, noGeneric, batch);
    return { batch, result };
  };
  return { records, entry, artifact, catalogEntry, desk, binding, send };
}

describe('the custodian calendar projection', () => {
  it('checks the content commitment and exact revision and uses the existing private desk projection once', async () => {
    const { records, binding, desk, send } = await fixture();
    const { batch, result } = await send();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(binding.execute).toHaveBeenCalledExactlyOnceWith({
      ...op,
      capability: 'wanderwell.get.studio.desk',
      profileText: text,
      record: records[studioLedgerKey],
    });
    expect(result).toEqual({
      owner: org,
      result: { version: 1, profileCharacterLimit: 96000, profileText: text, desk },
    });
    expect(JSON.stringify(result)).not.toContain('sensitive-proof');
  });

  it('takes a missing profile as authoritative only when all three records were readable and there is no register', async () => {
    const { records, entry, send, binding } = await fixture();
    const none = { 'content.catalog': null, [studioProfileKey]: null, [studioLedgerKey]: null };
    expect((await send(none)).result).toEqual({
      owner: org,
      result: { profileText: null, version: 0, profileCharacterLimit: 96000, desk: null },
    });
    expect(binding.execute).not.toHaveBeenCalled();
    expect((await send({ ...none, [studioLedgerKey]: records[studioLedgerKey] })).result).toMatchObject({
      error: { code: 'business_record_invalid' },
    });
    expect(
      (await send({ ...records, 'content.catalog': [entry], [studioProfileKey]: null })).result,
    ).toMatchObject({ result: { profileText: text, version: 1 } });
    for (const key of Object.keys(none)) {
      const partial = { ...records };
      delete partial[key];
      expect((await send(partial)).result).toMatchObject({ error: { code: 'business_vault_unavailable' } });
    }
  });

  it('refuses stale, misbound, public, oversized, or changed records before projecting any bookings', async () => {
    const { records, artifact, catalogEntry, binding, send } = await fixture();
    for (const override of [
      { 'content.catalog': [] },
      { 'content.catalog': [catalogEntry, catalogEntry] },
      { 'content.catalog': [{ ...catalogEntry, accessPolicy: 'public' }] },
      { [studioProfileKey]: { ...artifact, version: 9 } },
      { [studioProfileKey]: { ...artifact, accessPolicy: 'public' } },
      { [studioProfileKey]: { ...artifact, id: 'neighbor' } },
      { [studioProfileKey]: { ...artifact, bytesB64: btoa('changed') } },
      { [studioProfileKey]: { ...artifact, bytesB64: 'x'.repeat(385000) } },
      {
        'content.catalog': [{ ...catalogEntry, contentCommitment: undefined }],
        [studioProfileKey]: {
          ...artifact,
          commitment: undefined,
          bytesB64: btoa(JSON.stringify({ '@id': person })),
        },
      },
    ])
      expect((await send({ ...records, ...override })).result).toMatchObject({
        error: { code: 'business_record_invalid' },
      });
    expect((await send(records, op, binding, person)).result).toMatchObject({
      error: { code: 'business_vault_unavailable' },
    });
    expect(binding.execute).not.toHaveBeenCalled();
  });

  it('only admits a scoped steward read and rejects unexpected writes or a desk for a different register revision', async () => {
    const { records, desk, send } = await fixture();
    expect(studioPublicOperations.has(calendarCapability)).toBe(false);
    expect(studioSkillsFor('org', true).map((s) => s.id)).not.toContain(calendarCapability);
    for (const invalid of [
      { role: 'guest' as const },
      { role: 'team' as const },
      { person: org },
      { args: { business: person } },
      { args: { business: org, profileKey: 'other' } },
    ]) {
      const { batch, result } = await send(records, { ...op, ...invalid });
      expect(result).toMatchObject({ error: { status: 403 } });
      expect(batch).not.toHaveBeenCalled();
    }
    for (const decision of [
      { ok: true, result: desk, record: { version: 8 } },
      { ok: true, result: { ...desk, version: 5 } },
    ])
      expect((await send(records, op, { execute: async () => decision })).result).toMatchObject({
        error: { status: 409 },
      });
  });
});


it('records only bounded stage durations, accumulates retries and leaves payloads and failures untouched', async () => {
  const { CalendarTiming, calendarTime } = await import('../src/studio-calendar-timing');
  let now = 100;
  const timing = new CalendarTiming(() => now);
  const result = await timing.time('vaultBatchMs', async () => {
    await timing.time('mcpMs', async () => { now += 7; });
    await timing.time('mcpMs', async () => { now += 11; });
    now += 3;
    return 'private-calendar';
  });
  expect(result).toBe('private-calendar');
  await expect(timing.time('macMs', async () => { now++; throw Error('private-error'); })).rejects.toThrow('private-error');
  expect(timing.receipt({ businessMs: 999999, routeMs: -1, tokenMs: Infinity, custodyMs:'3', actor:'private' }))
    .toEqual({ businessMs:120000, vaultBatchMs:21, mcpMs:18, macMs:1 });
  expect(await calendarTime(undefined, 'mcpMs', async () => 'untimed')).toBe('untimed');
});
