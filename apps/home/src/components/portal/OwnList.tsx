'use client';
// One of a person's own lists (Ring 0 spec 473): tasks, address book or playbook drafts. The same component in every
// account state. Each change names the agent's tool; nothing here writes a record itself.
import { useCallback, useEffect, useState } from 'react';
import { useSession } from '../../context/session';
import { ensurePersonProfile, enablePersonProfile } from '../../home/person-interactions';
import { LISTS, runPersonList, type ListKind, type Who } from '../../home/person-lists';
import { Button, Empty, ErrorNote, List, Row } from '../../ui';
import { Meta, Note } from '../../ui';

type Entry = { id: string; done?: boolean; steps?: string[] | number } & Record<string, unknown>;
const titleOf = (e: Entry) => String(e.title ?? e.name ?? '');
const blank = (kind: ListKind) => Object.fromEntries(LISTS[kind].fields.map((f) => [f.name, ''])) as Record<string, string>;

export function OwnList({ kind, heading, intro, emptyWords }: { kind: ListKind; heading: string; intro?: string; emptyWords: string }) {
  const spec = LISTS[kind];
  const { session, agentAddress, reserved } = useSession();
  const [rows, setRows] = useState<Entry[] | null>(null);
  const [needsAllow, setNeedsAllow] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<Record<string, string>>(blank(kind));
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const who: Who | null = reserved ? { reserved } : session && agentAddress ? { session, agent: agentAddress.toLowerCase() } : null;
  const key = reserved ? `r:${reserved.agent}` : session ? `s:${agentAddress}` : '';

  const load = useCallback(async () => {
    if (!who) return;
    if ('reserved' in who) {
      const allowed = await ensurePersonProfile(who.reserved as never).catch(() => false);
      setNeedsAllow(!allowed);
      if (!allowed) { setRows([]); return; }
    }
    const out = await runPersonList<Record<string, Entry[]>>(who, spec.list, spec.listArgs, `my ${spec.noun}s`);
    if (!out.ok) { setErr(out.error); setRows((r) => r ?? []); return; }
    setErr(null); setRows(out.result[spec.rows] ?? []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, kind]);
  useEffect(() => { void load(); }, [load]);

  const change = async (label: string, toolId: string, args: Record<string, unknown>, words: string) => {
    if (!who) return false;
    setBusy(label); setErr(null);
    const out = await runPersonList(who, toolId, args, words);
    if (!out.ok) { setBusy(null); setErr(out.error); return false; }
    await load(); setBusy(null);
    return true;
  };
  const values = () => Object.fromEntries(spec.fields.map((f) => [f.name, 'lines' in f && f.lines ? form[f.name]!.split('\n') : form[f.name]!]));
  const save = async () => {
    const name = form[spec.fields[0]!.name]!.trim();
    if (!name) return;
    // An empty optional field is sent only on a change, where it clears what was there.
    const args = Object.fromEntries(Object.entries(values()).filter(([, v]) => editing || (Array.isArray(v) ? v.some((x) => x.trim()) : String(v).trim())));
    const ok = editing
      ? await change('save', spec.update, { id: editing, ...args }, `change my ${spec.noun} ${name}`)
      : await change('save', spec.add, args, `add ${name} to my ${spec.noun}s`);
    if (ok) { setForm(blank(kind)); setEditing(null); setAdding(false); }
  };
  const edit = async (e: Entry) => {
    let full = e;
    if (kind === 'draft' && who) {
      setBusy(e.id);
      const out = await runPersonList<{ draft: Entry }>(who, 'person.playbook.draft.read', { id: e.id }, `read my playbook draft ${titleOf(e)}`);
      setBusy(null);
      if (!out.ok) { setErr(out.error); return; }
      full = out.result.draft;
    }
    setForm(Object.fromEntries(spec.fields.map((f) => [f.name, Array.isArray(full[f.name]) ? (full[f.name] as string[]).join('\n') : String(full[f.name] ?? '')])));
    setEditing(e.id); setAdding(true);
  };

  if (!who) return null;
  if (needsAllow && 'reserved' in who) return (
    <section data-testid={`own-${kind}-allow`}>
      <h3 className="ui-h3">{heading}</h3>
      <Note>These are kept in your own vault. Confirm once and this session can read and change them until you sign out.</Note>
      {err && <ErrorNote>{err}</ErrorNote>}
      <Button size="sm" disabled={busy === 'allow'} onClick={() => {
        setBusy('allow'); setErr(null);
        enablePersonProfile(who.reserved as never).then(() => load(), () => setErr('That did not go through. Nothing was changed. Try again.')).finally(() => setBusy(null));
      }}>{busy === 'allow' ? 'Waiting for you to confirm…' : 'Allow'}</Button>
    </section>
  );
  return (
    <section data-testid={`own-${kind}`}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--sp-2)' }}>
        <h3 className="ui-h3">{heading}</h3>
        {!adding && <Button size="sm" data-testid={`own-${kind}-new`} onClick={() => { setForm(blank(kind)); setEditing(null); setAdding(true); }}>Add</Button>}
      </div>
      {intro && <Note>{intro}</Note>}
      {err && <ErrorNote>{err}</ErrorNote>}
      {adding && (
        <form style={{ display: 'grid', gap: 'var(--sp-2)', margin: 'var(--sp-3) 0' }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {spec.fields.map((f) => ('long' in f && f.long
            ? <textarea key={f.name} className="ui-input" style={{ height: 'auto', padding: '8px 10px' }} rows={'lines' in f && f.lines ? 5 : 2} placeholder={f.label} aria-label={f.label} value={form[f.name]} data-testid={`own-${kind}-${f.name}`} onChange={(e) => setForm({ ...form, [f.name]: e.target.value })} />
            : <input key={f.name} className="ui-input" type={'type' in f ? f.type : 'text'} placeholder={f.label} aria-label={f.label} required={'required' in f && f.required} value={form[f.name]} data-testid={`own-${kind}-${f.name}`} onChange={(e) => setForm({ ...form, [f.name]: e.target.value })} />))}
          <div style={{ display: 'flex', gap: 'var(--sp-2)' }}>
            <Button size="sm" variant="primary" type="submit" disabled={busy === 'save' || !form[spec.fields[0]!.name]!.trim()} data-testid={`own-${kind}-save`}>{busy === 'save' ? 'Saving…' : editing ? 'Save changes' : 'Save'}</Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => { setAdding(false); setEditing(null); }}>Cancel</Button>
          </div>
        </form>
      )}
      {rows === null && <Meta>Reading…</Meta>}
      {rows !== null && rows.length === 0 && !err && !adding && <Empty>{emptyWords}</Empty>}
      {rows !== null && rows.length > 0 && (
        <List>
          {rows.map((e) => (
            <Row key={e.id} testId={`own-${kind}-row`}
              title={<span style={e.done ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}>{titleOf(e)}</span>}
              meta={<>{[e.due && `due ${String(e.due).slice(0, 10)}`, e.organization, e.email, e.telephone, typeof e.steps === 'number' && `${e.steps} steps`, kind === 'draft' && 'inactive'].filter(Boolean).join(' · ') || (e.details ?? e.note ?? '') as string}</>}
              side={<>
                {kind === 'task' && <Button size="sm" variant="ghost" disabled={busy === e.id} data-testid="own-task-done" onClick={() => void change(e.id, 'person.task.done', { id: e.id, ...(e.done ? { undo: 'yes' } : {}) }, e.done ? `my task ${titleOf(e)} is not done after all` : `mark my task ${titleOf(e)} done`)}>{e.done ? 'Not done' : 'Done'}</Button>}
                <Button size="sm" variant="ghost" disabled={busy === e.id} onClick={() => void edit(e)}>Edit</Button>
                <Button size="sm" variant="ghost" disabled={busy === e.id} data-testid={`own-${kind}-remove`} onClick={() => void change(e.id, spec.remove, { id: e.id }, `remove my ${spec.noun} ${titleOf(e)}`)}>{busy === e.id ? 'Working…' : 'Remove'}</Button>
              </>}
            />
          ))}
        </List>
      )}
    </section>
  );
}
