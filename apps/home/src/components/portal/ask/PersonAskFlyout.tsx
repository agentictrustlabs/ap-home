'use client';

import { useEffect, useRef, useState } from 'react';
import type { PersonAskCommand, PersonAskReply } from '@ap-home/shared/person-access';
import type { PrivateRecordMeta } from '@ap-home/shared/private-agent';
import type { ReservedSession } from '../../../home/private-sign-in';
import { listRecords } from '../../../home/agent-records';
import { requestPerson } from '../../../home/person-request';
import { PaperclipIcon, XIcon } from '../../shared/Icons';
import './PersonAskFlyout.css';

const examples = [
  'What can you help me with?',
  'Create a task to review the meeting agenda',
  'Save a note about Friday’s planning session',
  'How many credentials do I have?',
  'How many tasks do I have?',
  'How many notes do I have?',
];

type Entry = { role: 'you' | 'agent'; text: string; note?: string; kind?: PersonAskReply['kind'] };
type Props = { session: ReservedSession; onClose(): void };

// The session gate owns the lifetime of this panel. The thread is for display
// only. Neither prior messages nor the Library's note bodies go into a turn.
export function PersonAskFlyout({ session, onClose }: Props) {
  const [thread, setThread] = useState<Entry[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [playbook, setPlaybook] = useState('');
  const [proposal, setProposal] = useState<string>();
  const [notes, setNotes] = useState<PrivateRecordMeta[]>();
  const [noteId, setNoteId] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const active = useRef<object | null>(null);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) onClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  useEffect(() => {
    input.current?.focus();
    return () => { active.current = null; };
  }, []);
  useEffect(() => {
    const panel = body.current;
    if (panel) panel.scrollTop = panel.scrollHeight;
    // Keep a long response readable from the beginning, especially when
    // reviewing a proposal. Never focus Confirm automatically.
    const latest = panel?.lastElementChild;
    if (panel && latest && latest.clientHeight > panel.clientHeight)
      latest.scrollIntoView({ block: 'start' });
    if (proposal) review.current?.focus({ preventScroll: true });
    else if (!busy && document.activeElement === document.body) input.current?.focus();
  }, [thread, busy, proposal, error]);

  const current = () => !!session.expires && session.expires > Date.now()/1000 && !location.search;
  function begin(label: string) {
    if (active.current) return;
    if (!current()) { onClose(); return; }
    const turn = {};
    active.current = turn;
    setError('');
    setBusy(label);
    return turn;
  }
  function finish(turn: object) {
    if (active.current !== turn) return;
    active.current = null;
    setBusy('');
    if (!current()) onClose();
  }
  function clearNote() { setNoteId(''); setNotes(undefined); }

  async function chooseNote() {
    if (notes) { clearNote(); input.current?.focus(); return; }
    const turn = begin('Finding your notes…');
    if (!turn) return;
    try {
      const titles = await listRecords(session.agent, 'note');
      if (active.current === turn && current()) setNotes(titles);
    } catch {
      if (active.current === turn) setError('Could not load your Library. You can ask without a note.');
    } finally { finish(turn); }
  }

  async function submit(confirm: boolean) {
    const text = message.trim();
    if (confirm ? !proposal : !!proposal || !text || text.length > 2000) return;
    const turn = begin(confirm ? 'Confirming…' : 'Thinking…');
    if (!turn) return;
    try {
      setPlaybook('');
      const requestId = crypto.randomUUID();
      const command: PersonAskCommand = confirm
        ? { op: 'person.confirm', requestId, proposalId: proposal! }
        : { op: 'person.ask', requestId, message: text, ...(noteId && { noteId }) };
      if (confirm) {
        // An ambiguous response cannot safely offer a second confirmation.
        setProposal(undefined);
      } else {
        const note = notes?.find(n => n.id === noteId);
        setThread(previous => [...previous, { role: 'you', text, ...(note && { note: note.title }) }]);
        clearNote();
        setMessage('');
      }
      const reply = await requestPerson(session.agent, command);
      if (active.current !== turn || !current()) return;
      if (reply.op !== command.op || reply.requestId !== requestId) throw Error('ask_mismatch');
      setPlaybook(reply.playbook === 'Unavailable' ? '' : reply.playbook);
      setThread(previous => [...previous, { role: 'agent', text: reply.text, kind: reply.kind }]);
      if (reply.kind === 'proposal') setProposal(reply.proposalId);
      if (reply.kind === 'clarify') setMessage(text);
    } catch {
      if (active.current === turn) {
        setError(confirm ? 'Could not confirm the change. Check Library or Work before asking again.'
          : 'Ask could not get a reply. Check your session and try again.');
      }
    } finally { finish(turn); }
  }

  function cancel() {
    if (!proposal || active.current) return;
    setProposal(undefined);
    setThread(previous => [...previous, {role:'agent', text:'Canceled. Nothing was saved.'}]);
  }

  return (
    <div id="person-ask" className="ask-flyout person-ask" role="dialog" aria-label="Asking your agent"
      data-testid="ask-flyout">
      <div className="ask-flyout-h">
        <div className="person-ask-title">
          <strong>Asking your agent</strong>
          <div className="muted">{playbook
            ? <>Active playbook · <bdi>{playbook}</bdi></>
            : 'Each question starts fresh.'}</div>
        </div>
        <button type="button" className="btn ghost" data-testid="ask-close" aria-label="Close Ask" onClick={onClose}>
          <XIcon size={16}/>
        </button>
      </div>
      <div className="ask-flyout-body" ref={body} role="log" aria-label="Conversation" aria-live="polite">
        {thread.length === 0 && <div className="person-ask-start">
          <p>Ask a question or plan your next step. You’ll review any note or task before it’s saved.</p>
          <strong>Try a question</strong>
          {examples.map(example => <button type="button" key={example} disabled={!!busy}
            onClick={() => { setMessage(example); input.current?.focus(); }}>{example}</button>)}
        </div>}
        {thread.map((entry, index) =>
          <div className={'ask-msg ' + entry.role} key={index}>
            {entry.note && <small><PaperclipIcon size={13}/> <bdi>{entry.note}</bdi></small>}
            {entry.kind === 'proposal' && <strong>Proposed change</strong>}
            {entry.kind === 'clarify' && <strong>More detail needed</strong>}
            {entry.kind === 'unavailable' && <strong>Unavailable</strong>}
            <div dir="auto">{entry.text}</div>
            {proposal && index === thread.length - 1 && (
              <div ref={review} tabIndex={-1} className="person-ask-review" role="group" aria-label="Review proposed change">
                <button type="button" className="ui-btn ui-btn--secondary" onClick={cancel}>Cancel</button>
                <button type="button" className="ui-btn ui-btn--primary" onClick={() => void submit(true)}>Confirm</button>
              </div>
            )}
            {entry.kind === 'clarify' && <small>Include the details in your question and ask again.</small>}
            {entry.kind === 'done' && ['/library','/work'].includes(location.pathname) &&
              <small>Refresh the list to see new items.</small>}
          </div>)}
        {busy && <div className="muted" role="status">{busy}</div>}
        {error && <div role="alert" className="ask-err">{error}</div>}
      </div>
      {!proposal && (
        <form autoComplete="off" onSubmit={e => { e.preventDefault(); void submit(false); }}>
          {notes && <div className="person-ask-note">
            {notes.length ? <select className="ui-input" aria-label="Library note" value={noteId}
              onChange={e => {
                setNoteId(e.target.value);
                if (e.target.value && !message.trim()) setMessage('Summarize this note');
              }}>
              <option value="">Choose a Library note</option>
              {notes.map(note => <option value={note.id} key={note.id}>{note.title}</option>)}
            </select> : <span role="status">No notes in your Library.</span>}
            <button type="button" className="btn ghost" aria-label="Remove note" onClick={clearNote}><XIcon size={16}/></button>
          </div>}
          <div id="person-ask-disclosure">Gemini may process your question. Ask shares only your message and the note you choose.</div>
          <div className="ask-flyout-f">
            <button type="button" className="ui-btn ui-btn--secondary" aria-label="Choose a Library note" title="Choose a Library note"
              disabled={!!busy} data-testid="ask-attach" aria-expanded={!!notes} onClick={() => void chooseNote()}>
              <PaperclipIcon size={16}/>
            </button>
            <textarea ref={input} rows={2} className="ui-input" data-testid="ask-input" aria-label="Message"
              placeholder="Ask your agent…" value={message} disabled={!!busy} maxLength={2000} spellCheck={false}
              aria-describedby="person-ask-disclosure" onChange={e => setMessage(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submit(false);
                }
              }}/>
            <button type="submit" className="ui-btn ui-btn--primary" disabled={!!busy || !message.trim()}>Ask</button>
          </div>
        </form>
      )}
    </div>
  );
}
