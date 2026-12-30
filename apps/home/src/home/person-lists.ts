// A person's own lists (Ring 0 spec 473): tasks, address book, playbook drafts.
//
// One way in for a page: name the agent's tool and its arguments. A deployed person's request is a supplied plan run by
// their agent's harness (the same tool Ask reaches). Before the account is deployed the same tool runs in the runtime
// over the same records, under the session permission (spec 472). The page, the tool and the record do not differ.
import { ask } from './ask';

export type ListKind = 'task' | 'entry' | 'draft';
export interface PersonalTask { id: string; title: string; due?: string; details?: string; done: boolean; doneAt?: string; updatedAt: string }
export interface AddressBookEntry { id: string; name: string; organization?: string; email?: string; telephone?: string; agent?: string; note?: string; updatedAt: string }
export interface PlaybookDraft { id: string; title: string; goal?: string; when?: string; steps: string[]; limits?: string; updatedAt: string }
export type Who = { session: { token: string }; agent: string } | { reserved: { agent: string } };
export type Ran<T> = { ok: true; result: T } | { ok: false; error: string };

const refusedIn = (r: unknown): string | null => {
  const o = r as { refused?: unknown } | null;
  return o && typeof o === 'object' && typeof o.refused === 'string' ? o.refused : null;
};

export async function runPersonList<T = Record<string, unknown>>(who: Who, toolId: string, args: Record<string, unknown>, words: string): Promise<Ran<T>> {
  try {
    if ('reserved' in who) {
      const agent = who.reserved.agent;
      const res = await fetch(`/a2a/interactions/${agent}/person.list`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-home-private': 'reserved-v1', 'x-home-agent': agent }, body: JSON.stringify({ toolId, args, words }),
      });
      const out = res.ok ? (await res.json().catch(() => null)) as { ok?: boolean; result?: T; error?: string } | null : null;
      if (!out) return { ok: false, error: 'Your vault did not answer. Reload to see what was kept, then try again.' };
      if (!out.ok) return { ok: false, error: out.error ?? 'That could not be done.' };
      const refused = refusedIn(out.result);
      return refused ? { ok: false, error: refused } : { ok: true, result: out.result as T };
    }
    const out = await ask(who.session, { message: words, addressee: who.agent as never, runRef: `list-${toolId}-${Date.now().toString(36)}`, presented: null, supplied: [], rowsOnly: true, plan: { steps: [{ toolId, args }] } });
    const r = out.reply;
    if (r.kind === 'answer') {
      const result = (r.results ?? []).find((x) => x.toolId === toolId)?.result as T | undefined;
      if (!result) return { ok: false, error: `Your agent's playbook does not carry this yet (${toolId}).` };
      const refused = refusedIn(result);
      return refused ? { ok: false, error: refused } : { ok: true, result };
    }
    if (r.kind === 'done') {
      const refused = refusedIn(r.result);
      return refused ? { ok: false, error: refused } : { ok: true, result: (r.result ?? {}) as T };
    }
    if (r.kind === 'prompt') return { ok: false, error: 'Your agent needs more to do that. Say it in Ask.' };
    return { ok: false, error: r.kind === 'authority_required' ? 'Your agent asked for a signature, which your own list never needs. Nothing was changed.' : `Your agent answered ${r.kind}.` };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** What each list is called, which tools serve it and which fields a person fills. One table, read by one component. */
export const LISTS = {
  task: { noun: 'task', list: 'person.task.list', listArgs: { filter: 'all' }, rows: 'tasks', add: 'person.task.add', update: 'person.task.update', remove: 'person.task.remove',
    fields: [{ name: 'title', label: 'Task', required: true }, { name: 'due', label: 'Due', type: 'date' }, { name: 'details', label: 'Details', long: true }] },
  entry: { noun: 'address book entry', list: 'person.addressbook.list', listArgs: {}, rows: 'entries', add: 'person.addressbook.add', update: 'person.addressbook.update', remove: 'person.addressbook.remove',
    fields: [{ name: 'name', label: 'Name', required: true }, { name: 'organization', label: 'Organization' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'telephone', label: 'Phone' }, { name: 'agent', label: 'Agent address' }, { name: 'note', label: 'Note', long: true }] },
  draft: { noun: 'playbook draft', list: 'person.playbook.draft.list', listArgs: {}, rows: 'drafts', add: 'person.playbook.draft.save', update: 'person.playbook.draft.save', remove: 'person.playbook.draft.remove',
    fields: [{ name: 'title', label: 'Title', required: true }, { name: 'goal', label: 'Goal', long: true }, { name: 'when', label: 'When it applies', long: true }, { name: 'steps', label: 'Steps, one per line', long: true, lines: true }, { name: 'limits', label: 'Limits', long: true }] },
} as const satisfies Record<ListKind, { noun: string; list: string; listArgs: object; rows: string; add: string; update: string; remove: string; fields: ReadonlyArray<{ name: string; label: string; required?: boolean; type?: string; long?: boolean; lines?: boolean }> }>;
