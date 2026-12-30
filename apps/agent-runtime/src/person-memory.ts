// Ring 0 spec 472 step 2 / spec 473. A person's own tools for a session whose account is not deployed.
//
// The SAME invokers every harness runs (`memoryFactsInvoker`, `personListsInvoker`, from Ring 0), over the same records.
// What differs is only what backs the two record ports: here, the session permission, through Ring 0's
// `revisionedRecordPorts`. The gate and the vault check every request. No tool is implemented here; nothing is kept here.
import { z } from 'zod';
import type { InvokeContext } from '@agenticprimitives/orchestration';
import { checkedPersonReply, type PersonAccessGate, type PersonCommand } from '@ap-home/shared/person-access';
import { OWN_RECORDS } from '@ap-home/shared/person-profile';
import { memoryFactsInvoker, MEMORY_LIST, MEMORY_REMEMBER, MEMORY_FORGET, personListsInvoker, isPersonListTool, revisionedRecordPorts, withRevisionedPorts, type RevisionedRecordStore } from '@agenticprimitives/context';

export const memoryOps = ['memory.list', 'memory.remember', 'memory.forget', 'person.list'] as const;
export const isMemoryOp = (op: string): op is typeof memoryOps[number] => (memoryOps as readonly string[]).includes(op);
const input = {
  'memory.list': z.strictObject({}),
  'memory.remember': z.strictObject({ fact: z.string().trim().min(1).max(600), tags: z.array(z.string().trim().min(1).max(40)).max(8).optional() }),
  'memory.forget': z.strictObject({ id: z.string().min(1).max(120) }),
  'person.list': z.strictObject({ toolId: z.string().max(60).refine(isPersonListTool), args: z.record(z.string().max(40), z.unknown()), words: z.string().trim().min(1).max(400) }),
};
type Who = { iss: string; chainId: number; agent: `0x${string}`; session: `0x${string}` };

/** The session permission as a revisioned store. The gate and the vault check every call; nothing is decided here. */
function sessionStore(gate: PersonAccessGate, who: Who): RevisionedRecordStore {
  const ask = async (command: PersonCommand) => checkedPersonReply(command, await gate.interact({ ...who, command }));
  return {
    async get(key) {
      const read = await ask({ op: 'record.get', recordType: key } as PersonCommand);
      return read && 'ok' in read && read.ok && 'record' in read ? { record: read.record, revision: read.revision } : null;
    },
    async put(key, revision, record) {
      const wrote = await ask({ op: 'record.put', recordType: key, revision, record } as PersonCommand);
      return !wrote || !('ok' in wrote) ? null : wrote.ok ? { revision: wrote.revision } : 'conflict';
    },
  };
}

/** `null` when the vault gave no answer or refused. `{ ok: false }` carries words for the person. */
export async function handlePersonMemory(gate: PersonAccessGate, who: Who, op: typeof memoryOps[number], body: unknown) {
  const args = input[op].parse(body) as Record<string, unknown>;
  // The person's own request in their own session: their turn, with their words as the goal.
  const turn = (goal: string) => ({ intent: { goal }, step: { id: 's0' }, index: 0, supplied: [{ stepRef: 's0', data: { keep: 'yes' } }] }) as unknown as InvokeContext;
  const ports = () => revisionedRecordPorts({ subject: who.agent, keys: OWN_RECORDS, store: sessionStore(gate, who) });
  try {
    // Once more when another device saved in between: read again, apply the same change to what is there now.
    const out = await withRevisionedPorts(ports, async (p) => {
      if (op === 'person.list') {
        const result = await personListsInvoker(p, who.agent)(args.toolId as string, args.args as Record<string, unknown>, turn(args.words as string));
        return { ok: true as const, result };
      }
      const memory = memoryFactsInvoker(p, who.agent);
      // The memory tool reads a failed read as "nothing remembered". Read first here, so an unanswered vault is never
      // shown as an empty memory or written over.
      await p.readSubjectRecord(who.agent, 'memory.facts');
      if (op === 'memory.remember') {
        const r = await memory(MEMORY_REMEMBER, { fact: args.fact, ...(args.tags ? { tags: args.tags } : {}) }, turn(String(args.fact))) as { remembered?: boolean };
        if (!r.remembered) return { ok: false as const, error: 'the fact could not be kept' };
      } else if (op === 'memory.forget') {
        const r = await memory(MEMORY_FORGET, { id: args.id }, turn('forget that')) as { forgotten?: boolean; refused?: string };
        if (!r.forgotten) return { ok: false as const, error: r.refused ?? 'no remembered fact has that id' };
      }
      const listed = await memory(MEMORY_LIST, {}, turn('what do you remember about me')) as { facts?: unknown[] };
      return { ok: true as const, entries: listed.facts ?? [] };
    });
    if (!out) return null;
    if ('done' in out) return out.done;
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : 'that could not be done' };
  }
  return { ok: false as const, error: 'This was changed somewhere else. Reload, then try again.' };
}
