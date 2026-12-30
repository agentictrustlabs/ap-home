// Ring 0 spec 472 step 2. What a person's agent remembers about them, for a session whose account is not deployed.
//
// The same record (`memory.facts`) and the same functions the agent's own memory tools use, so a fact kept before the
// account is deployed is the fact the agent reads after. The record is reached under the session permission, which the
// gate and the vault check on every request. Nothing is kept here.
import { rememberFact, forgetFact, factsOf, FACTS_RECORD } from '@agenticprimitives/context';
import { z } from 'zod';
import { checkedPersonReply, type PersonAccessGate, type PersonCommand } from '@ap-home/shared/person-access';

export const memoryOps = ['memory.list', 'memory.remember', 'memory.forget'] as const;
export const isMemoryOp = (op: string): op is typeof memoryOps[number] => (memoryOps as readonly string[]).includes(op);
const input = {
  'memory.list': z.strictObject({}),
  'memory.remember': z.strictObject({ fact: z.string().trim().min(1).max(600), tags: z.array(z.string().trim().min(1).max(40)).max(8).optional() }),
  'memory.forget': z.strictObject({ id: z.string().min(1).max(120) }),
};
type Who = { iss: string; chainId: number; agent: `0x${string}`; session: `0x${string}` };

/** `null` when the vault gave no answer or refused. `{ ok: false }` carries words for the person. */
export async function handlePersonMemory(gate: PersonAccessGate, who: Who, op: typeof memoryOps[number], body: unknown) {
  const args = input[op].parse(body);
  const ask = async (command: PersonCommand) => checkedPersonReply(command, await gate.interact({ ...who, command }));
  // One more try when another device saved in between: read again, apply the same change to what is there now.
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = await ask({ op: 'record.get', recordType: FACTS_RECORD } as PersonCommand);
    if (!read || !('ok' in read) || !read.ok || !('record' in read)) return null;
    const prev = factsOf(read.record);
    if (op === 'memory.list') return { ok: true as const, entries: prev.entries };
    let next: typeof prev, extra: object;
    if (op === 'memory.remember') {
      const a = args as z.infer<typeof input['memory.remember']>;
      const r = rememberFact(prev, { fact: a.fact, source: 'you', saidAs: a.fact, ...(a.tags?.length ? { tags: a.tags } : {}) });
      if ('error' in r) return { ok: false as const, error: r.error };
      next = r.next; extra = { remembered: r.entry, updated: r.updated };
    } else {
      const r = forgetFact(prev, (args as z.infer<typeof input['memory.forget']>).id);
      if (!r.removed) return { ok: false as const, error: 'no remembered fact has that id', entries: prev.entries };
      next = r.next; extra = { forgotten: r.removed };
    }
    const wrote = await ask({ op: 'record.put', recordType: FACTS_RECORD, revision: read.revision, record: next } as PersonCommand);
    if (!wrote || !('ok' in wrote)) return null;
    if (wrote.ok) return { ok: true as const, entries: next.entries, ...extra };
  }
  return { ok: false as const, error: 'This was changed somewhere else. Reload, then try again.' };
}
