// Ring 0 spec 472 step 2: remembered facts for a session whose account is not deployed.
import { expect, it } from 'vitest';
import { FACTS_RECORD, factsOf } from '@agenticprimitives/context';
import { handlePersonMemory } from '../src/person-memory';
import type { PersonAccessGate } from '@ap-home/shared/person-access';

const who = { iss: 'https://home.test', chainId: 1, agent: ('0x' + '1'.repeat(40)) as `0x${string}`, session: ('0x' + 'a'.repeat(64)) as `0x${string}` };
function vault() {
  const s = { rev: -1, data: null as unknown, down: false, bump: 0, asked: [] as string[] };
  const gate = { async interact(q: { agent: string; command: { op: string; recordType: string; revision?: number; record?: unknown } }) {
    const c = q.command; s.asked.push(c.op + ':' + c.recordType);
    if (s.down || q.agent !== who.agent || c.recordType !== FACTS_RECORD) return null;
    if (c.op === 'record.get') return s.rev < 0 ? { ok: true, revision: 0, record: null } : { ok: true, revision: s.rev + 1, record: s.data };
    if (s.bump > 0) { s.bump--; s.rev++; s.data = s.data ?? factsOf(null); }
    if (c.revision !== s.rev + 1) return { ok: false, conflict: true };
    s.rev++; s.data = c.record; return { ok: true, revision: s.rev + 1 };
  } } as unknown as PersonAccessGate;
  return { s, gate };
}

it('keeps, lists and forgets facts in the ordinary memory record', async () => {
  const { s, gate } = vault();
  expect(await handlePersonMemory(gate, who, 'memory.list', {})).toEqual({ ok: true, entries: [] });
  const kept = await handlePersonMemory(gate, who, 'memory.remember', { fact: 'I read in the morning' });
  expect(kept).toMatchObject({ ok: true, updated: false, entries: [{ fact: 'I read in the morning', source: 'you' }] });
  // The record a deployed person's agent reads, in its own form.
  expect(factsOf(s.data).entries).toHaveLength(1);
  expect((s.data as { type: string }).type).toBe(factsOf(null).type);
  const id = (kept as { entries: { id: string }[] }).entries[0]!.id;
  expect(await handlePersonMemory(gate, who, 'memory.remember', { fact: 'I read in the morning' })).toMatchObject({ ok: true, updated: true });
  expect(await handlePersonMemory(gate, who, 'memory.forget', { id: 'nope' })).toMatchObject({ ok: false });
  expect(await handlePersonMemory(gate, who, 'memory.forget', { id })).toMatchObject({ ok: true, entries: [] });
  expect(new Set(s.asked)).toEqual(new Set(['record.get:' + FACTS_RECORD, 'record.put:' + FACTS_RECORD]));
});

it('applies the change to what is there after another device saved, and never reports what did not land', async () => {
  const { s, gate } = vault();
  s.bump = 1;
  expect(await handlePersonMemory(gate, who, 'memory.remember', { fact: 'first' })).toMatchObject({ ok: true });
  s.bump = 2;
  expect(await handlePersonMemory(gate, who, 'memory.remember', { fact: 'second' })).toMatchObject({ ok: false, error: expect.stringContaining('changed somewhere else') });
  expect(factsOf(s.data).entries.map(e => e.fact)).toEqual(['first']);
  s.down = true;
  expect(await handlePersonMemory(gate, who, 'memory.list', {})).toBeNull();
  expect(await handlePersonMemory(gate, who, 'memory.remember', { fact: 'third' })).toBeNull();
  await expect(handlePersonMemory(gate, who, 'memory.remember', { fact: '' })).rejects.toThrow();
  await expect(handlePersonMemory(gate, who, 'memory.forget', { id: 'x', recordType: 'content.catalog' })).rejects.toThrow();
});
