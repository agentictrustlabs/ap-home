// Ring 0 spec 472 step 2: remembered facts for a session whose account is not deployed.
import { expect, it } from 'vitest';
import { FACTS_RECORD, factsOf } from '@agenticprimitives/context';
import { handlePersonMemory } from '../src/person-memory';
import type { PersonAccessGate } from '@ap-home/shared/person-access';

const who = { iss: 'https://home.test', chainId: 1, agent: ('0x' + '1'.repeat(40)) as `0x${string}`, session: ('0x' + 'a'.repeat(64)) as `0x${string}` };
function vault() {
  const s = { rev: -1, data: null as unknown, down: false, bump: 0, asked: [] as string[], only: FACTS_RECORD as string };
  const gate = { async interact(q: { agent: string; command: { op: string; recordType: string; revision?: number; record?: unknown } }) {
    const c = q.command; s.asked.push(c.op + ':' + c.recordType);
    if (s.down || q.agent !== who.agent || c.recordType !== s.only) return null;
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
  expect(kept).toMatchObject({ ok: true, entries: [{ fact: 'I read in the morning', source: 'you' }] });
  // The record a deployed person's agent reads, in its own form.
  expect(factsOf(s.data).entries).toHaveLength(1);
  expect((s.data as { type: string }).type).toBe(factsOf(null).type);
  const id = (kept as { entries: { id: string }[] }).entries[0]!.id;
  expect(await handlePersonMemory(gate, who, 'memory.remember', { fact: 'I read in the morning' })).toMatchObject({ ok: true, entries: [{}] });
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

it('runs the same list tools the harness runs, over the session permission, one read and one write a change', async () => {
  const { s, gate } = vault();
  s.only = 'person.tasks';
  const run = (toolId: string, args: object, words: string) => handlePersonMemory(gate, who, 'person.list', { toolId, args, words });
  expect(await run('person.task.list', { filter: 'all' }, 'my tasks')).toMatchObject({ ok: true, result: { count: 0, tasks: [] } });
  s.asked.length = 0;
  const added = await run('person.task.add', { title: 'call the plumber' }, 'add call the plumber to my tasks') as { result: { task: { id: string } } };
  expect(added).toMatchObject({ ok: true, result: { added: true, record: 'person.tasks' } });
  expect(s.asked).toEqual(['record.get:person.tasks', 'record.put:person.tasks']);
  expect(s.data).toMatchObject({ v: 1, entries: [{ title: 'call the plumber', done: false }] });
  expect(await run('person.task.done', { id: added.result.task.id }, 'mark my task done')).toMatchObject({ ok: true, result: { changed: true, task: { done: true } } });
  // A refusal from the tool is an answer with words, never a silent success.
  expect(await run('person.task.remove', { id: 'nope' }, 'remove my task')).toMatchObject({ ok: true, result: { done: false, refused: expect.any(String) } });
  // Another device saved in between: the change is applied to what is there now.
  s.bump = 1;
  expect(await run('person.task.add', { title: 'second' }, 'add second to my tasks')).toMatchObject({ ok: true, result: { added: true } });
  // Only a person's own lists; never another tool, another record or an unanswered vault.
  await expect(run('person.memory.remember', { fact: 'x' }, 'x')).rejects.toThrow();
  await expect(run('treasury.payment.execute', {}, 'pay')).rejects.toThrow();
  expect(await run('person.addressbook.list', {}, 'my address book')).toBeNull();
  s.down = true;
  expect(await run('person.task.add', { title: 'third' }, 'add third')).toBeNull();
});
