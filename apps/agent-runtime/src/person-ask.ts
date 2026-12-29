// A bounded Ask turn in the person's A2A object. The harness can answer or
// suggest a record. Only a second, confirmed request reaches the save port.
import { runIntent } from '@agenticprimitives/orchestration';
import {
  checkedPersonAskReply, checkedPersonReply, type PersonAskCommand, type PersonAskProposal,
  type PersonAskReply, type PersonInteraction, type PersonAccessGate, type PersonCommand,
} from '@ap-home/shared/person-access';
import { z } from 'zod';
import type { Hex } from 'viem';
import { answerPersonQuestion, type PersonAskModelEnv } from './person-ask-model.js';
import { loadPersonAskPlaybook, type PersonAskPlaybook } from './person-ask-playbook.js';

type RecordDraft = PersonAskProposal['record'];
type Session = Omit<PersonInteraction, 'command'>;
type AskEnv = PersonAskModelEnv & { PERSON_ACCESS?: PersonAccessGate };
type Guidance = { kind: 'answer' | 'clarify' | 'unavailable'; text: string };
type Suggestion = Guidance | { kind: 'proposal'; record: RecordDraft };
type Count = 'note' | 'task' | 'credential';
const libraryNote = z.strictObject({
  version: z.literal(1), kind: z.literal('note'),
  fields: z.strictObject({ tags: z.string(), text: z.string().trim().min(1).max(12000) }),
});
const unavailable = (text: string): Guidance => ({ kind: 'unavailable', text });
const clarify = (text: string): Guidance => ({ kind: 'clarify', text });
const answer = (text: string): Guidance => ({ kind: 'answer', text });
const countKind = (message: string) => {
  const match = /^(?:how many|count|show the number of) (?:my |saved |private )?(note|task|credential|vc)s?\b(?: do i have| in my (?:library|vault)| are there)?[?!. ]*$/i.exec(message);
  const kind = match?.[1]?.toLowerCase();
  return kind === 'vc' ? 'credential' : kind === 'credential' || kind === 'note' || kind === 'task' ? kind : null;
};

// Only an express request in the owner's own words can propose an action.
// Never interpret a note, generated answer or previously displayed text as one.
function draft(message: string): Suggestion | undefined {
  const m = /^(?:(?:could|can|would) you )?(?:please )?(?:add|save|create|make|write) (?:me )?(?:(?:a|an|new|a new|my) )?(note|task)\b(?:\s*(?:about |to |for |called |titled |[:–-]\s*)?([\s\S]*))$/i.exec(message);
  if (!m) return;
  const content = m[2]?.trim();
  const kind = m[1]!.toLowerCase() === 'task' ? 'task' : 'note';
  if (!content || /^[?.!]$/.test(content)) return clarify('What would you like the ' + kind + ' to say? Include it in a new request.');
  const line = content.split(/[\n\r]/)[0]!.replace(/\s+/g, ' ').trim();
  if (!line || /[\p{Cc}\p{Cf}]/u.test(line)) return clarify('Please include a plain text title on the first line.');
  const title = line.length > 120 ? Array.from(line).slice(0, 72).join('').trimEnd() + '…' : line;
  const fields = kind === 'note' ? { tags: '', text: content } : { done: false, due: '', details: title === content ? '' : content };
  return { kind: 'proposal', record: { kind, title, body: JSON.stringify({ version: 1, kind, fields }) } };
}

function preview(record: RecordDraft) {
  const { title, kind, body } = record;
  const { fields } = JSON.parse(body);
  if (kind === 'note') return 'Save a new note in your Library?\nTitle — ' + title + '\n\n' + fields.text;
  return 'Create a new task in Work?\nTask — ' + title + (fields.details ? '\n\n' + fields.details : '') +
    '\n\nNo due date or reminder will be set.';
}

async function advise(playbook: PersonAskPlaybook, message: string,
  note: { title: string; body: string } | undefined, count: (kind: Count) => Promise<Guidance>,
  model: (doc?: {title: string; text: string}) => Promise<Guidance | null>): Promise<Suggestion> {
  if (/^(?:help|what can you (?:do|help me with)|(?:which|what)(?: active)? playbook (?:do you use|are you using|is active))[?!. ]*$/i.test(message)) {
    return answer('I’m using ' + playbook.label + ' ' + playbook.archetypeVersion +
      (playbook.source === 'default' ? ', the default person playbook.' : ', your assigned playbook.') +
      ' I can answer questions, summarize a note you choose, and count your saved notes, tasks or credentials. I can also prepare a new note or task. You review it before I save it.');
  }
  const kind = countKind(message);
  if (kind) return count(kind);
  const proposal = draft(message);
  if (proposal) return note ? clarify('To create a record, remove the attachment and include the exact text in your request.') : proposal;
  if (/^(?:(?:could|can|would|will) you )?(?:please )?(?:send|share|email|pay|transfer|publish|issue|verify|sign|deploy|grant|invite|delegate|revoke|suspend|register|claim|book|schedule|delete|remove|edit|update|cancel|complete|mark|approve|execute|run|create|add|save)\b/i.test(message))
    return unavailable('I can only save a new Library note or Work task after your confirmation. I haven’t taken that action.');
  if (!note && /\b(?:this|my|the|attached|selected) (?:selected |attached )?notes?\b/i.test(message))
    return clarify('Choose one Library note, then ask your question again with the note attached.');
  let doc;
  if (note) {
    try { doc = { title: note.title, text: libraryNote.parse(JSON.parse(note.body)).fields.text }; }
    catch { return unavailable('Choose a readable Library note with up to 12,000 characters.'); }
  }
  return (await model(doc)) ?? unavailable('I couldn’t get an answer from the model. Please try again later.');
}

export async function runPersonAsk(env: AskEnv, session: Session, input: PersonAskCommand): Promise<PersonAskReply | null> {
  const access = env.PERSON_ACCESS;
  if (!access) return null;
  const { requestId, op } = input;
  const call = async (cmd: PersonCommand) => {
    const reply = checkedPersonReply(cmd, await access.interact({ ...session, command: cmd }));
    return reply && 'op' in reply ? reply : null;
  };
  const initial = await call(input.op === 'person.ask'
    ? { op: 'ask.begin', requestId, ...(input.noteId && { noteId: input.noteId }) }
    : { op: 'ask.consume', requestId, proposalId: input.proposalId });
  if (!initial || (initial.op !== 'ask.begin' && initial.op !== 'ask.consume')) return null;
  const current = async () => {
    const status = await call({ op: 'ask.current' });
    return status?.op === 'ask.current' && status.expires > Math.floor(Date.now() / 1000);
  };
  const respond = (result: Pick<PersonAskReply, 'kind'|'text'|'proposalId'>, playbook: string) =>
    checkedPersonAskReply(input, { ...result, op, requestId, playbook });
  let playbook;
  try {
    playbook = await loadPersonAskPlaybook(session.agent, async (owner, key) => {
      if (owner !== session.agent || key !== 'archetype.assignment') throw Error('ask_scope');
      return initial.assignment;
    });
  } catch {
    return await current() ? respond(unavailable('I couldn’t verify the active playbook. No action was taken.'), 'Unavailable') : null;
  }
  const { label, digest } = playbook;
  if (input.op === 'person.confirm') {
    if (initial.op !== 'ask.consume' || initial.playbookDigest !== digest) return null;
    // The gate consumed the session-bound proposal exactly once and reloaded
    // the assignment. The ordinary record port checks current owner access
    // again and only creates this id. It verifies every saved field on return.
    const { title, body, kind } = initial.record;
    const saved = await call({ op: 'personal.record', command: { kind, action: 'save',
      record: { id: input.proposalId, title, body, revision: 0 } } });
    if (saved?.op !== 'personal.record' || saved.result.action !== 'save') return null;
    return respond({ kind: 'done', text: kind === 'note' ? 'Saved the note in your Library.' : 'Created the task in Work.' }, label);
  }
  if (initial.op !== 'ask.begin' || !!initial.note !== !!input.noteId || initial.expires <= Math.floor(Date.now()/1000)) return null;
  const count = async (kind: Count) => {
    const r = await call({ op: 'personal.record', command: { action: 'list', kind } });
    if (r?.op !== 'personal.record' || r.result.action !== 'list') return unavailable('I couldn’t read that collection.');
    const n = r.result.records.length;
    return answer('You have ' + n + ' saved ' + kind + (n === 1 ? '' : 's') +
      (kind === 'credential' ? ' in Other credentials. This counts stored copies only. I haven’t verified them.' : '.'));
  };
  // One informational step, without generic app hooks, transcript writes,
  // replay, re-planning or an effect tool. Never send the note into the plan.
  const id = 'person.ask.advice';
  const result = await runIntent({ goal: input.message, context: { principal: session.agent } }, {
    principal: session.agent, maxSteps: 1, maxReplans: 0,
    tools: [{ id, description: 'Answer one person question or prepare a draft for review.' }],
    planner: { async plan() { return { steps: [{ toolId: id, args: {} }] }; } },
    async invoke(tool, args) {
      if (tool !== id || Object.keys(args).length) throw Error('ask_scope');
      return advise(playbook, input.message, initial.note, count,
        doc => answerPersonQuestion(env, session.agent, playbook, input.message, doc));
    },
  });
  if (result.outcome !== 'completed' || result.steps.length !== 1 || !result.result) return null;
  const suggestion = result.result as Suggestion;
  if (suggestion.kind !== 'proposal') return await current() ? respond(suggestion, label) : null;
  const proposalId = crypto.randomUUID();
  const staged = await call({ op: 'ask.stage', requestId, proposalId, record: suggestion.record, playbookDigest: digest as Hex });
  if (staged?.op !== 'ask.stage' || staged.proposalId !== proposalId) return null;
  return respond({ kind: 'proposal', proposalId, text: preview(suggestion.record) }, label);
}
