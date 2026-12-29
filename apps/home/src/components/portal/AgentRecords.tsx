'use client';

import { useEffect, useRef, useState } from 'react';
import type { Hex } from 'viem';
import { privateRecordCapacity } from '@ap-home/shared/private-agent';
import { getRecord, listRecords, recordId, removeRecord, saveRecord } from '../../home/agent-records';
import {
  Avatar, Button, Card, Chip, Empty, ErrorNote, KeyValue, List, PageHead, Row, SearchInput, SkeletonRows, Toolbar, Unknown, useReadyReport,
} from '../../ui';
import { Field } from '../shared/ui/layout';
import {
  blankFields, definitions, encodeFields, MAX_BYTES, readFields, utf8Size, validTitle,
  type RecordHead, type RecordKind, type StoredRecord, type Values,
} from './AgentRecordsModel';
import { downloadCopy, previewCopy, readCollection, restoreCopy } from './AgentRecordsTransfer';
import './AgentRecords.css';
import { LegacyPersonalProfile } from './AgentRecordsLegacy';
export { LegacyPersonalProfile };

type Preview = Awaited<ReturnType<typeof previewCopy>>;
type Selection = { record: StoredRecord; fields: Values };
type Tasks = Record<string,Values>;

function unpack(kind:RecordKind, record:StoredRecord):Selection {
  return {record, fields:readFields(kind,record.body)};
}

function RecordEditor({kind,initial,busy,cancel,save}:{
  kind:RecordKind; initial:Selection|null; busy:boolean; cancel:()=>void;
  save:(title:string, fields:Values)=>void;
}) {
  const schema=definitions[kind];
  const [title,setTitle]=useState(initial?.record.title ?? '');
  const [values,setValues]=useState(()=>initial?.fields ?? blankFields(kind));
  const [invalid,setInvalid]=useState(false);
  const bytes=utf8Size(encodeFields(kind,values));
  function set(key:string,v:string|boolean) {
    setValues(prev=>({...prev,[key]:v}));
    setInvalid(false);
  }
  return <Card title={(initial?'Edit ':'New ')+schema.subject}>
    <form autoComplete="off" onSubmit={e=>{
      e.preventDefault();
      try {
        if (!validTitle(title)) return setInvalid(true);
        readFields(kind,encodeFields(kind,values));
      } catch { return setInvalid(true); }
      save(title.trim(),values);
    }}>
      <fieldset disabled={busy} className="agent-record-fields">
        <Field required label={schema.titleLabel}>
          <input autoFocus className="ui-input" placeholder={schema.example} required maxLength={120}
            value={title} onChange={e=>{setTitle(e.target.value);setInvalid(false);}}/>
        </Field>
        {schema.fields.map(f=><Field key={f.key} label={f.label} required={f.required}>
          {f.type==='checkbox' ? <input type="checkbox" checked={values[f.key]===true}
            onChange={e=>set(f.key,e.target.checked)}/> :
          f.type==='area' ? <textarea className="ui-input" rows={f.rows} placeholder={f.placeholder}
            required={f.required} value={String(values[f.key])} onChange={e=>set(f.key,e.target.value)}/> :
          <input className="ui-input" type={f.type ?? 'text'} placeholder={f.placeholder}
            required={f.required} value={String(values[f.key])} onChange={e=>set(f.key,e.target.value)}/>}
        </Field>)}
        {bytes>MAX_BYTES ? <ErrorNote>Shorten the content by at least {bytes-MAX_BYTES} bytes. Each record holds 32 KiB.</ErrorNote> :
          invalid && <ErrorNote>Check the required fields and remove any hidden control characters.</ErrorNote>}
        <Toolbar>
          <Button type="submit" variant="primary" disabled={bytes>MAX_BYTES}>Save {schema.subject}</Button>
          <Button onClick={cancel}>Cancel</Button>
        </Toolbar>
      </fieldset>
    </form>
  </Card>;
}

type ViewProps = {agent:Hex; kind:RecordKind; initialId?:string};

export function AgentRecords(props:ViewProps) {
  if (props.kind==='profile') return <LegacyPersonalProfile agent={props.agent} initialId={props.initialId}/>;
  return <EditableRecords {...props}/>;
}

function EditableRecords({agent,kind,initialId}:ViewProps) {
  const schema=definitions[kind];
  const limit=privateRecordCapacity(kind);
  const [records,setRecords]=useState<RecordHead[]|null>(null);
  const [tasks,setTasks]=useState<Tasks>({});
  const [selection,setSelection]=useState<Selection|null>(null);
  const [editing,setEditing]=useState(false);
  const [deleting,setDeleting]=useState(false);
  const [query,setQuery]=useState('');
  const [preview,setPreview]=useState<Preview|null>(null);
  const [busy,setBusy]=useState('Loading…');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const file=useRef<HTMLInputElement>(null);
  const active=useRef<object|null>(null);
  type Current=()=>boolean;
  useReadyReport('private-'+kind,!!busy);

  function run(label:string, failure:string, action:(current:Current)=>Promise<void>) {
    if (active.current) return;
    const request={};
    active.current=request;
    const current=()=>active.current===request;
    setBusy(label);
    setError('');
    setNotice('');
    void action(current).catch(()=>{
      if (current()) setError(failure);
    }).finally(()=>{
      if (current()) { active.current=null; setBusy(''); }
    });
  }

  function refresh(targetId?:string) {
    run('Loading…','Refresh to try again.',async current=>{
      setRecords(null);
      setSelection(null);
      setEditing(false);
      setDeleting(false);
      setPreview(null);
      const heads=await listRecords(agent,kind);
      if (!current()) return;
      if (heads.length>limit) throw Error('private_record_limit');
      if (kind==='task') {
        const items=await readCollection(agent,kind,heads,current);
        if (!current()) return;
        setTasks(Object.fromEntries(items.map(r=>[r.id,readFields(kind,r.body)])));
      }
      setRecords(heads);
      if (targetId) {
        const head=heads.find(r=>r.id===targetId);
        if (!head) {
          setError('This item is no longer in your records.');
          return;
        }
        await select(head,current);
      }
    });
  }
  // The portal mounts a fresh page per owner and kind. Cancel multi-record
  // operations on unmount, including React's development replay of effects.
  useEffect(()=>{ refresh(initialId); return ()=>{ active.current=null; }; },[agent,kind,initialId]);

  function clearMessages() { setError(''); setNotice(''); }
  async function select(head:RecordHead,current:Current) {
    const r=await getRecord(agent,kind,head.id);
    if (head.revision!==r.revision || head.title!==r.title) throw Error('private_record_changed');
    if (current()) setSelection(unpack(kind,r));
  }
  function open(head:RecordHead) {
    run('Opening…','This item could not be opened. Refresh to read the latest version.',current=>select(head,current));
  }
  function save(title:string, fields:Values) {
    run('Saving…','Save unconfirmed. Copy your changes, then cancel and refresh to check the latest version.',async current=>{
      const r=await saveRecord(agent,kind,{title,body:encodeFields(kind,fields),
        id:selection?.record.id ?? recordId(),revision:selection?.record.revision ?? 0});
      if (!current()) return;
      const item=unpack(kind,r);
      setSelection(item);
      setRecords(prev=>[{id:r.id,title:r.title,revision:r.revision},...(prev??[]).filter(h=>h.id!==r.id)]);
      if (kind==='task') setTasks(prev=>({...prev,[r.id]:item.fields}));
      setEditing(false);
      setQuery('');
      setNotice('Saved.');
    });
  }
  function discard(r:StoredRecord) {
    run('Deleting…','Deletion unconfirmed. Refresh before trying again.',async current=>{
      await removeRecord(agent,kind,r.id,r.revision);
      if (!current()) return;
      setRecords(prev=>(prev??[]).filter(h=>h.id!==r.id));
      setSelection(null);
      setDeleting(false);
      setQuery('');
      setNotice('Deleted.');
    });
  }

  const list=records??[];
  const matches=list.filter(r=>r.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const locked=!!busy;
  const full=list.length>=limit;
  const create=<Button variant="primary" disabled={locked || !!preview} onClick={()=>{clearMessages();setEditing(true);}}>
    New {schema.subject}
  </Button>;
  const back=()=>{clearMessages();setSelection(null);setDeleting(false);};
  const addCount=preview?.additions.length??0;
  const fits=addCount+list.length<=limit;

  return <div className="agent-records">
    <PageHead title={schema.heading} description={schema.description} actions={editing ? <Chip>Private draft</Chip> :
      selection ? <Button disabled={locked} onClick={back}>Back to list</Button> :
      <><Button disabled={locked} onClick={()=>refresh()}>Refresh</Button>{!!list.length && !full && create}</>}/>
    {error && <ErrorNote>{error}</ErrorNote>}
    <div role="status" className="agent-record-status">{busy || notice}</div>
    {editing ? <RecordEditor kind={kind} initial={selection} busy={locked} save={save}
      cancel={()=>{clearMessages();setEditing(false);}}/> :
    selection ? <Card title={selection.record.title} head={<Chip>Private</Chip>}>
      {deleting ? <>
        <p>Delete this {schema.subject} permanently? You can only restore it from a saved copy.</p>
        <Toolbar>
          <Button disabled={locked} variant="danger" onClick={()=>discard(selection.record)}>Confirm deletion</Button>
          <Button disabled={locked} onClick={()=>setDeleting(false)}>Keep {schema.subject}</Button>
        </Toolbar>
      </> : <>
        <KeyValue rows={schema.fields.filter(f=>selection.fields[f.key]!=='' ).map(f=>[
          f.label, f.type==='checkbox' ? (selection.fields[f.key]?'Yes':'No') :
            <span className="agent-record-value">{selection.fields[f.key]}</span>,
        ])}/>
        <Toolbar>
          {kind==='task' && <Button disabled={locked} variant="primary"
            onClick={()=>save(selection.record.title,{...selection.fields,done:!selection.fields.done})}>
            {selection.fields.done?'Reopen task':'Mark complete'}
          </Button>}
          <Button disabled={locked} variant={kind==='task'?'secondary':'primary'} onClick={()=>{clearMessages();setEditing(true);}}>Edit</Button>
          <Button disabled={locked} variant="ghost" onClick={()=>{clearMessages();setDeleting(true);}}>Delete</Button>
        </Toolbar>
      </>}
    </Card> :
    records===null ? locked ? <SkeletonRows/> : <Unknown read={schema.heading+' could not be loaded'}/> :
    <>
      {!list.length ? <Empty title={'No '+schema.subject+' saved yet'} action={create}/> : <>
        <Toolbar>
          <SearchInput aria-label="Search titles" placeholder="Search titles" value={query} onChange={e=>setQuery(e.target.value)}/>
          {query && <Button size="sm" variant="ghost" onClick={()=>setQuery('')}>Clear</Button>}
          <Chip>{query ? matches.length+' of '+list.length : list.length+' / '+limit}</Chip>
        </Toolbar>
        {!matches.length ? <Empty title="No titles match your search"/> :
        <List>{matches.map(head=>{
          const task=tasks[head.id];
          return <Row key={head.id} title={<button type="button" className="agent-record-open"
            disabled={locked || !!preview} onClick={()=>open(head)}>
            {kind==='contact' && <Avatar name={head.title}/>}
            <span>{head.title}</span>
          </button>} meta={task?.due ? 'Due '+task.due : null}
            side={task ? <Chip tone={task.done?'ok':undefined}>{task.done?'Done':'Open'}</Chip> :
              <Button size="sm" disabled={locked || !!preview} aria-label={'Open '+head.title} onClick={()=>open(head)}>Open</Button>}/>;
        })}</List>}
      </>}
      <details className="agent-record-copies">
        <summary>Back up or restore</summary>
        <p>Download now or later from Records in full Home. These private records stay separate after setup. Keep the unencrypted JSON file safe.</p>
        <input type="file" ref={file} hidden aria-label="Select a backup" accept=".json,application/json" onChange={e=>{
          const selected=e.target.files?.[0];
          e.target.value='';
          if (selected) run('Checking file…','Could not verify this file. Choose a backup for this agent and collection, then refresh if needed.',
            async current=>{
              const result=await previewCopy(agent,kind,selected,list,current);
              if (current()) setPreview(result);
            });
        }}/>
        {preview ? <>
          <p>{addCount} to add · {preview.skipped} skipped. Existing records will stay unchanged.</p>
          {!!addCount && <ul>{preview.additions.map(r=><li key={r.id}>{r.title}</li>)}</ul>}
          {!fits && <ErrorNote>There is not enough room to restore this copy. The limit is {limit}.</ErrorNote>}
          <Toolbar>
            <Button disabled={locked || !fits || !addCount} variant="primary" onClick={()=>
              run('Restoring…','Collection changed or unavailable. Refresh before restoring.',async current=>{
                const done=await restoreCopy(agent,kind,list,preview.additions,current);
                if (!current()) return;
                setPreview(null);
                setQuery('');
                if (done.length!==addCount) {
                  setRecords(null);
                  setError('Confirmed '+done.length+' of '+addCount+'. Refresh to see saved records before trying again.');
                  return;
                }
                setRecords([...done.map(({id,title,revision})=>({id,title,revision})),...list]);
                if (kind==='task') setTasks({...tasks,...Object.fromEntries(done.map(r=>[r.id,readFields(kind,r.body)]))});
                setNotice('Restored '+done.length+'.');
              })}>Restore copies</Button>
            <Button disabled={locked} onClick={()=>{clearMessages();setPreview(null);}}>Cancel</Button>
          </Toolbar>
        </> : <Toolbar>
          <Button disabled={locked || !list.length} onClick={()=>run('Preparing download…','Download stopped. Refresh and try again.',
            current=>downloadCopy(agent,kind,list,current))}>Download JSON</Button>
          <Button disabled={locked} onClick={()=>file.current?.click()}>Import JSON</Button>
        </Toolbar>}
      </details>
    </>}
  </div>;
}
