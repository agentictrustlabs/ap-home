'use client';

import { useEffect, useRef, useState } from 'react';
import type { Hex } from 'viem';
import { listRecords } from '../../home/agent-records';
import { Button, Card, ErrorNote, KeyValue, Toolbar } from '../../ui';
import { readFields, type StoredRecord } from './AgentRecordsModel';
import { downloadCopy, readCollection } from './AgentRecordsTransfer';

type Props = { agent: Hex; onCopyAbout?: (about:string)=>void; initialId?:string };

/** Earlier profile documents are private archives. Open only on request,
 * keep retired fields in the backup, and never guess a structured name. */
export function LegacyPersonalProfile(props:Props) {
  return <EarlierProfile key={props.agent + (props.initialId ?? '')} {...props}/>;
}

function EarlierProfile({agent, onCopyAbout, initialId}:Props) {
  const [data,setData]=useState<{record:StoredRecord; location:string; about:string}|null>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [copied,setCopied]=useState(false);
  const mounted=useRef(false);

  async function read() {
    setBusy(true);
    setError('');
    try {
      const heads=await listRecords(agent,'profile');
      if (!mounted.current) return;
      if (heads.length>1 || (initialId && heads[0]?.id!==initialId)) throw Error('unexpected_archive');
      if (!heads.length) return setData(null);
      const [record]=await readCollection(agent,'profile',heads,()=>mounted.current);
      if (!mounted.current) return;
      const fields=readFields('profile',record.body);
      setData({record,location:String(fields.location),about:String(fields.about)});
    } catch {
      setError('Could not open the earlier profile. Your current profile is unchanged.');
    } finally { setBusy(false); }
  }

  useEffect(()=>{
    mounted.current=true;
    if (initialId) void read();
    return ()=>{mounted.current=false;};
  },[initialId]);

  async function download(record:StoredRecord) {
    setBusy(true);
    setError('');
    try {
      await downloadCopy(agent,'profile',[record],()=>mounted.current);
    } catch {
      setError('Download stopped. Reopen the record to check the latest version.');
    } finally { setBusy(false); }
  }

  if (data===null) return <p role="status">No earlier private profile found.</p>;
  if (!data) return <div>
    {error && <ErrorNote>{error}</ErrorNote>}
    <Button disabled={busy} onClick={()=>void read()}>{busy?'Opening…':'View earlier private profile'}</Button>
  </div>;

  return <Card quiet title="Earlier private profile">
    <p>Read-only. These details stay separate from your current profile. The unencrypted download includes all original fields.</p>
    <KeyValue rows={[
      ['Display name',data.record.title],['Location',data.location || '—'],['About you',data.about || '—'],
    ]}/>
    {error && <ErrorNote>{error}</ErrorNote>}
    {copied && <p role="status">Copied to the draft. Review it and choose Save to keep the change.</p>}
    <Toolbar>
      <Button disabled={busy} onClick={()=>void download(data.record)}>Download earlier profile</Button>
      {onCopyAbout && data.about.trim() && data.about.length<=300 && !copied &&
        <Button disabled={busy} onClick={()=>{onCopyAbout(data.about);setCopied(true);}}>Copy About you into draft</Button>}
    </Toolbar>
  </Card>;
}
