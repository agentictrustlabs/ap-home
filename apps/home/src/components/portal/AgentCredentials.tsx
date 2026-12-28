'use client';

import { useEffect, useRef, useState } from 'react';
import type { Hex } from 'viem';
import { privateBodyBytes, privateRecordLimit, type PrivateRecord, type PrivateRecordMeta } from '@ap-home/shared/private-agent';
import { getRecord, listRecords, recordId, removeRecord, saveRecord } from '../../home/agent-records';
import { Button, Card, Chip, Empty, ErrorNote, KeyValue, List, Row, Section, Toolbar, Unknown } from '../../ui';
import { inspectCredential, inspectPresentationRequest, type CredentialInspection } from './AgentCredentials.inspect';

type Props = { agent: Hex; chainId: number };
type RequestInfo = ReturnType<typeof inspectPresentationRequest>;
const kind = 'credential';

export function CredentialDetails({ view }: { view: CredentialInspection }) {
  return <>
    <KeyValue rows={[
      ['Type', <bdi>{view.type}</bdi>], ['Declared issuer', <bdi>{view.issuer}</bdi>],
      ['Account in file', <bdi>{view.subject}</bdi>], ['Format', view.format],
      ['Claim names', <bdi>{view.claims.join(', ')}</bdi>],
      ['Starts', view.validFrom], ['Ends', view.validUntil], ['Dates', view.time],
    ]} />
    <p>Home checked the file format and account. The issuer, signature, suspension and revocation status remain unchecked.</p>
    {view.hasOpening && <p>This copy includes the private code a recipient can use to look up its status.</p>}
    <details>
      <summary>Show original document</summary>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{view.body}</pre>
    </details>
  </>;
}

function RequestDetails({ info }: { info: RequestInfo }) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, info.expires * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [info]);
  return <Card title="Presentation request" head={<Chip tone="warn">{expired ? 'Expired' : 'Unverified'}</Chip>}>
    <KeyValue rows={[
      ['Requester', info.requester], ['Requested issuer', info.issuer], ['Purpose', info.purpose],
      ['Claim names', info.fields.join(', ')], ['Retention', info.retentionSeconds ? info.retentionSeconds + ' seconds' : 'No retention requested'],
      ['Onward sharing', info.onwardSharing ? 'Requested' : 'No'], ['Expires', new Date(info.expires * 1000).toISOString()],
    ]} />
    <p>The requester’s identity and signature remain unchecked. This review stays on your device.
      Home has not signed a presentation or sent any credentials.</p>
  </Card>;
}

export function downloadPrivateText(contents: string, filename: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

export function downloadCredential(view: CredentialInspection) {
  if (view.format === 'vc+jwt') {
    const mime = 'application/vc+jwt';
    downloadPrivateText(view.body, 'credential.vc.jwt', mime);
  } else {
    downloadPrivateText(view.body, 'credential.vc.json', 'application/json');
  }
}

export function AgentCredentials({ agent, chainId }: Props) {
  return <Library key={chainId + '/' + agent} agent={agent} chainId={chainId} />;
}

function Library({ agent, chainId }: Props) {
  const [list, setList] = useState<PrivateRecordMeta[]>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'credential' | 'request'>();
  const [draft, setDraft] = useState(''), [title, setTitle] = useState('');
  const [preview, setPreview] = useState<CredentialInspection>();
  const [request, setRequest] = useState<RequestInfo>();
  const [selected, setSelected] = useState<PrivateRecord>();
  const [confirm, setConfirm] = useState<'export' | 'remove'>();
  const locked = useRef(false), active = useRef(false);
  useEffect(() => {
    let left = false;
    active.current = true;
    void listRecords(agent, kind).then(rows => { if (!left) setList(rows); })
      .catch(() => { if (!left) setList(undefined); })
      .finally(() => { if (!left) setBusy(false); });
    return () => { left = true; active.current = false; };
  }, [agent]);

  function reset() {
    setPreview(undefined); setSelected(undefined); setConfirm(undefined); setRequest(undefined);
    setMode(undefined); setDraft(''); setTitle(''); setError(''); setNotice('');
  }
  async function run(work: () => Promise<void>, failure: string) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setNotice('');
    try { await work(); } catch { setError(failure); }
    finally { locked.current = false; setBusy(false); }
  }
  const refresh = () => run(async () => {
    setList(undefined);
    if (selected) reset();
    setList(await listRecords(agent, kind));
  }, 'Could not refresh your credential list. Check your session and try again.');
  const choose = (next: typeof mode) => { reset(); setMode(next); };
  const load = (file: File) => run(async () => {
    setDraft('');
    if (file.size > privateBodyBytes) throw Error();
    setDraft(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()));
  }, 'Choose a UTF-8 credential or request up to 32 KiB.');
  function review() {
    setError(''); setNotice('');
    try {
      if (mode === 'request') setRequest(inspectPresentationRequest(draft, agent, chainId));
      else {
        const view = inspectCredential(draft, agent, chainId);
        setPreview(view);
        setTitle(view.type.length <= 120 && view.type.trim() === view.type ? view.type : 'Credential');
      }
    } catch {
      setError(mode === 'request' ? 'Choose a current AP account presentation request addressed to this agent.' :
        'Choose a supported signed credential for this agent and network. Check the document and the 32 KiB limit.');
    }
  }
  const full = !!list && list.length >= privateRecordLimit;
  const validTitle = title.trim().length > 0 && title.length <= 120 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(title);
  const save = () => run(async () => {
    if (!preview || !list || full || !validTitle) return;
    const entry = { id: recordId(), title: title.trim(), body: preview.body, revision: 0 };
    // An uncertain write requires a fresh list. Never retry it automatically.
    setList(undefined);
    const saved = await saveRecord(agent, kind, entry);
    if (saved.id !== entry.id || saved.revision !== 1 || saved.body !== entry.body || saved.title !== entry.title) throw Error();
    setList([{ id: saved.id, title: saved.title, revision: saved.revision }, ...list]);
    reset(); setNotice('Private copy saved. It remains unverified.');
  }, 'Could not confirm the save. Refresh and check your list before trying again.');
  async function read(row: PrivateRecordMeta) {
    const file = await getRecord(agent, kind, row.id);
    if (file.id !== row.id || file.revision !== row.revision || file.title !== row.title) throw Error();
    return file;
  }
  const open = (row: PrivateRecordMeta) => run(async () => {
    reset();
    const file = await read(row);
    setSelected(file);
    setPreview(inspectCredential(file.body, agent, chainId));
  }, 'Could not inspect this copy. Refresh to check for changes or an unsupported format.');
  const exportSelected = () => run(async () => {
    if (!selected || confirm !== 'export') return;
    setConfirm(undefined);
    const file = await read(selected);
    if (!active.current || file.body !== selected.body) throw Error();
    downloadCredential(inspectCredential(file.body, agent, chainId));
  }, 'Could not export this copy. Refresh and review it again.');
  const remove = () => run(async () => {
    if (!selected || !list || confirm !== 'remove') return;
    setList(undefined); setConfirm(undefined);
    await removeRecord(agent, kind, selected.id, selected.revision);
    setList(list.filter(r => r.id !== selected.id));
    reset(); setNotice('Private copy removed. Its issuer controls revocation.');
  }, 'Could not confirm removal. Refresh to see which copies remain.');

  return <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    <Section title="Private credentials" count={list?.length}
      aside={<Button size="sm" disabled={busy} onClick={refresh}>Refresh</Button>}>
      <p>Keep a credential already issued to your agent in your private vault.
        Saving a copy grants no access and sends nothing to the issuer.</p>
      {!list && !busy && <Unknown read="your private credential list" />}
      {!mode && !selected && <Toolbar>
        <Button variant="primary" disabled={busy || !list || full} onClick={() => choose('credential')}>Import credential</Button>
        <Button disabled={busy} onClick={() => choose('request')}>Review a request</Button>
      </Toolbar>}
      {full && <p>All {privateRecordLimit} spaces are in use. Remove a copy before importing another.</p>}
      {busy && <p role="status">Checking private records…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {mode && !preview && !request && <Card title={mode === 'credential' ? 'Import a credential' : 'Review a presentation request'}>
        <p>{mode === 'credential'
          ? 'Choose an AP account credential in JSON or a web-issued VC-JWT. Review the contents before saving.'
          : 'Inspect a time-limited AP account request locally. This page cannot approve or answer it.'}</p>
        <label>Choose a file up to 32 KiB
          <input type="file" className="ui-input" disabled={busy} accept=".json,.jwt,.txt,application/json,application/vc+jwt"
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void load(file); }} />
        </label>
        <label>{mode === 'credential' ? 'Paste credential' : 'Paste request'}
          <textarea className="ui-input" rows={6} autoComplete="off" autoCapitalize="off" spellCheck={false}
            value={draft} onChange={e => setDraft(e.target.value)} disabled={busy} />
        </label>
        <Toolbar>
          <Button variant="primary" disabled={busy || !draft.trim()} onClick={review}>
            {mode === 'credential' ? 'Review credential' : 'Inspect request'}
          </Button>
          <Button disabled={busy} onClick={reset}>Cancel</Button>
        </Toolbar>
      </Card>}
      {request && <>
        <RequestDetails info={request} />
        <Button onClick={reset}>Clear request</Button>
      </>}
      {(selected || preview) && <Card title={selected ? <bdi>{selected.title}</bdi> : 'Review credential'} head={<Chip tone="warn">Unverified</Chip>}>
        {preview && <CredentialDetails view={preview} />}
        {!selected && preview && <>
          <label>Private title
            <input className="ui-input" autoComplete="off" maxLength={120} value={title} disabled={busy}
              onChange={e => setTitle(e.target.value)} />
          </label>
          <Toolbar>
            <Button variant="primary" disabled={busy || !list || full || !validTitle} onClick={save}>Save private copy</Button>
            <Button disabled={busy} onClick={reset}>Cancel</Button>
          </Toolbar>
        </>}
        {selected && !confirm && <Toolbar>
          {preview && <Button disabled={busy} onClick={() => setConfirm('export')}>Export</Button>}
          <Button variant="danger" disabled={busy || !list} onClick={() => setConfirm('remove')}>Remove</Button>
          <Button disabled={busy} onClick={reset}>Close</Button>
        </Toolbar>}
        {confirm && <>
          <p>{confirm === 'export'
            ? 'The downloaded file is unencrypted. Anyone with it can see all claims and any private status code.'
            : 'Remove this copy from your vault? This leaves the original credential and any shared copies unchanged.'}</p>
          <Toolbar>
            {confirm === 'export' ? <Button variant="primary" disabled={busy} onClick={exportSelected}>Download copy</Button>
              : <Button variant="danger" disabled={busy} onClick={remove}>Confirm removal</Button>}
            <Button disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
          </Toolbar>
        </>}
      </Card>}
      {!selected && !mode && list && (list.length === 0 ?
        <Empty title="No private credentials saved">Import a credential to keep it with this agent.</Empty> :
        <List>{list.map(row => <Row key={row.id} title={<bdi>{row.title}</bdi>} meta="Unverified"
          side={<Button size="sm" disabled={busy} onClick={() => open(row)}>Inspect</Button>} />)}</List>)}
    </Section>
  </div>;
}
