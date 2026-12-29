'use client';

// Spec 470. A deployed owner's session can read the earlier documents. This
// path never authenticates with a private cookie or writes to either store.
import { useEffect, useRef, useState } from 'react';
import {
  addr, checkedPrivateArchiveReply, privateRecordKind, privateRecordKinds, privateRecordRead,
  type PrivateRecord, type PrivateRecordKind, type PrivateRecordMeta, type PrivateRecordRead,
} from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';
import { useSession } from '../../context/session';
import { CHAIN_ID } from '../../lib/chain';
import { privateSignInEnabled } from '../../lib/private-sign-in';
import { Button, Card, Chip, Empty, ErrorNote, KeyValue, List, Row, Toolbar } from '../../ui';
import { CredentialDetails, downloadCredential, downloadPrivateText } from './AgentCredentials';
import { inspectCredential } from './AgentCredentials.inspect';
import { definitions, readFields, recordExport } from './AgentRecordsModel';

type Owner = { agent: Hex; token: string };
type Collection = Owner & { kind: PrivateRecordKind };

async function read(owner: Owner, input: PrivateRecordRead, signal: AbortSignal) {
  const cmd = privateRecordRead.parse(input);
  const response = await fetch('/connect/private-archive', {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin', signal,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + owner.token, 'x-home-agent': addr.parse(owner.agent) },
    body: JSON.stringify(cmd),
  });
  if (!response.ok) throw Error('archive_unavailable');
  const result = checkedPrivateArchiveReply(cmd, await response.json());
  if (!result) throw Error('archive_mismatch');
  return result;
}

function preview({ agent, kind }: Collection, file: PrivateRecord) {
  if (kind === 'credential') {
    try { return <CredentialDetails view={inspectCredential(file.body, agent, CHAIN_ID)} />; }
    catch { /* Older and unknown formats remain available verbatim as plain text. */ }
  } else if (kind !== 'setting') {
    try {
      const values = readFields(kind, file.body);
      return <KeyValue rows={definitions[kind].fields.filter(f => values[f.key] !== '').map(f => [
        f.label, f.type === 'checkbox' ? (values[f.key] ? 'Yes' : 'No') :
          <span style={{ whiteSpace: 'pre-wrap' }}>{values[f.key]}</span>,
      ])} />;
    } catch { /* Preserve an older record even when the current form cannot read it. */ }
  }
  return <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{file.body}</pre>;
}

function ArchiveList(props: Collection) {
  const { kind, agent, token } = props;
  const [list, setList] = useState<PrivateRecordMeta[]>();
  const [file, setFile] = useState<PrivateRecord>();
  const [busy, setBusy] = useState(true), [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    setBusy(true); setFailed(false); setList(undefined); setFile(undefined);
    void read({ agent, token }, { action: 'list', kind }, request.signal).then(result => {
      if (result.action !== 'list') throw Error('archive_mismatch');
      if (!request.signal.aborted) setList(result.records);
    }).catch(() => { if (!request.signal.aborted) setFailed(true); })
      .finally(() => { if (!request.signal.aborted) setBusy(false); });
    return () => request.abort();
  }, [agent, kind, token, refresh]);

  async function run(task: (signal: AbortSignal) => Promise<void>) {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true); setFailed(false);
    try { await task(signal); }
    catch { if (!signal.aborted) setFailed(true); }
    finally { if (!signal.aborted) setBusy(false); }
  }

  async function get(head: PrivateRecordMeta, signal: AbortSignal) {
    const result = await read(props, { action: 'get', kind, id: head.id }, signal);
    signal.throwIfAborted();
    if (result.action !== 'get' || result.record.revision !== head.revision || result.record.title !== head.title)
      throw Error('archive_changed');
    return result.record;
  }

  function original(selected: PrivateRecord) {
    return run(async signal => {
      const current = await get(selected, signal);
      if (current.body !== selected.body) throw Error('archive_changed');
      if (kind === 'credential') {
        let view;
        try { view = inspectCredential(current.body, agent, CHAIN_ID); } catch { /* Plain text only. */ }
        if (view) return downloadCredential(view);
      }
      downloadPrivateText(current.body, 'archived-' + kind + '.txt');
    });
  }

  function collection() {
    return run(async signal => {
      if (!list?.length || kind === 'credential' || kind === 'setting') return;
      const records: PrivateRecord[] = [];
      for (let i = 0; i < list.length; i += 3)
        records.push(...await Promise.all(list.slice(i, i + 3).map(head => get(head, signal))));
      signal.throwIfAborted();
      downloadPrivateText(recordExport(agent, kind, records), 'archived-' + kind + '.json', 'application/json');
    });
  }

  return <>
    <Toolbar>
      {file && <Button disabled={busy} onClick={() => { setFile(undefined); setFailed(false); }}>Back to list</Button>}
      <Button disabled={busy} onClick={() => setRefresh(n => n + 1)}>Refresh</Button>
      {!file && !!list?.length && kind !== 'credential' && kind !== 'setting' &&
        <Button disabled={busy} onClick={() => void collection()}>Download collection</Button>}
    </Toolbar>
    {busy && <p role="status">Reading archive…</p>}
    {failed && <ErrorNote>Could not read these archived records. Refresh or sign in again.</ErrorNote>}
    {file ? <Card quiet title={<bdi>{file.title}</bdi>} head={kind === 'credential' && <Chip tone="warn">Unverified</Chip>}>
      {preview(props, file)}
      <Button disabled={busy} onClick={() => void original(file)}>Download original</Button>
    </Card> : list && (list.length ? <List>{list.map(head =>
      <Row key={head.id} title={<bdi>{head.title}</bdi>} meta={'Revision ' + head.revision}
        side={<Button size="sm" disabled={busy} onClick={() => void run(async signal => setFile(await get(head, signal)))}>
          View</Button>} />)}</List> : <Empty title="No archived records in this collection" />)}
  </>;
}

function ArchiveBrowser(owner: Owner) {
  const [kind, setKind] = useState<PrivateRecordKind>();
  return <>
    <p>This read-only archive contains the private records you saved before deployment.
      Downloaded files are unencrypted. Keep them somewhere private.</p>
    <label>Archived collection
      <select value={kind ?? ''} className="ui-input"
        onChange={e => setKind(privateRecordKind.safeParse(e.target.value).data)}>
        <option value="">Choose a collection</option>
        {privateRecordKinds.map(k => <option value={k} key={k}>
          {k === 'credential' ? 'Credentials' : k === 'setting' ? 'Settings' : definitions[k].heading}
        </option>)}
      </select>
    </label>
    {kind && <ArchiveList key={kind} {...owner} kind={kind} />}
  </>;
}

export function PrivateArchive() {
  const { session, agentAddress, agentDeployed } = useSession();
  const agent = agentAddress?.toLowerCase() as Hex | undefined;
  const token = session?.token;
  const [enabled, setEnabled] = useState(false);
  const [opened, setOpened] = useState<Owner>();
  useEffect(() => {
    let current = true;
    setOpened(undefined); setEnabled(false);
    if (agentDeployed && agent && token) void privateSignInEnabled().then(ok => {
      if (current) setEnabled(ok);
    }).catch(() => { /* Hide this optional feature when availability is unknown. */ });
    return () => { current = false; };
  }, [agent, agentDeployed, token]);
  if (!enabled || !agentDeployed || !agent || !token) return null;
  const expanded = opened?.agent === agent && opened.token === token;
  return <Card style={{ overflowWrap: 'anywhere' }}>
    <Button aria-expanded={expanded} onClick={() => setOpened(expanded ? undefined : { agent, token })}>
      Records from before deployment
    </Button>
    {expanded && <ArchiveBrowser agent={agent} token={token} />}
  </Card>;
}
