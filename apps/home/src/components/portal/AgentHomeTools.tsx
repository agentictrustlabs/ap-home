'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Hex } from 'viem';
import { privateRecordKinds, type PrivateRecordKind, type PrivateRecordMeta } from '@ap-home/shared/private-agent';
import { listRecords } from '../../home/agent-records';
import type { ReservedSession } from '../../home/private-sign-in';
import { CHAIN_ID } from '../../lib/chain';
import { Button, Card, Empty, ErrorNote, List, PageHead, Row, Section } from '../../ui';
import { FullHomeSetup } from '../FullHomeSetup';
import type { NavItem } from './nav';
import { AgentRecords } from './AgentRecords';
import type { RecordKind } from './AgentRecordsModel';

export function AgentIdentity({ session }: { session: ReservedSession }) {
  const [setup, setSetup] = useState(false);
  const [result, setResult] = useState('');
  const account = 'eip155:' + CHAIN_ID + ':' + session.agent;
  const ids = [
    ['Agent address', session.agent], ['Account', account], ['Account DID', 'did:pkh:' + account],
    ['Smart Agent DID', 'did:sa:' + account],
  ] as const;
  return <>
    <Section title="Agent identity">
      <p>Use the agent address when another person wants to grant you access. Sharing an identifier lets others recognize the same agent later.</p>
      <List>{ids.map(([label, value]) => <Row key={label} title={label} meta={value} side={
        <Button size="sm" aria-label={'Copy ' + label.toLowerCase()} onClick={async () => {
          try { await navigator.clipboard.writeText(value); setResult(label + ' copied.'); }
          catch { setResult('Select the identifier to copy it manually.'); }
        }}>Copy</Button>
      } />)}</List>
      {result && <p role="status">{result}</p>}
    </Section>
    {setup ? <FullHomeSetup session={session} cancel={() => setSetup(false)} /> :
      <Section title="Account deployment">
        <Card><p>You can keep using your personal pages without a deployment fee. Changing custody or recovery settings, registering a public name and connecting to deployed services require account deployment.</p>
          <p>Deployment can incur fees. You can download your earlier personal records from Records afterward.</p>
          <Button disabled={session.method === 'google'} onClick={() => setSetup(true)}>Review deployment</Button>
          {session.method === 'google' && <p>Deployment through Google sign-in is unavailable.</p>}
        </Card>
      </Section>}
  </>;
}

type Result = PrivateRecordMeta & { kind: PrivateRecordKind };
export function PersonalSearch({ agent, collections, records }: { agent: Hex; records?: boolean; collections: Record<PrivateRecordKind, NavItem> }) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Result[]>([]);
  const [missed, setMissed] = useState<string[]>([]);
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const [open, setOpen] = useState<{kind: RecordKind; id: string}>();
  useEffect(() => {
    let active = true;
    setBusy(true);
    setMissed([]);
    setFound([]);
    // Only the titles of personal collections. Limit simultaneous requests
    // so other tabs and private grant checks can still make progress.
    const pending = privateRecordKinds.filter(kind => records || kind !== 'setting');
    const read = async () => {
      while (active && pending.length) {
        const kind = pending.shift()!;
        try {
          const rows = await listRecords(agent, kind);
          if (active) setFound(old => old.concat(rows.map(row => ({ ...row, kind }))));
        } catch { if (active) setMissed(old => [...old, collections[kind].label]); }
      }
    };
    void Promise.all([read(), read()]).then(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [agent, collections, revision, records]);
  const results = found.filter(r => r.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a,b) => a.title.localeCompare(b.title));
  if (open) return <>
    <Button onClick={() => { setOpen(undefined); setRevision(i => i+1); }}>Back to search</Button>
    <AgentRecords agent={agent} kind={open.kind} initialId={open.id} />
  </>;
  return <>
    <PageHead title={records ? "Records" : "Search"} description="Find your personal records by title or display name." />
    <input className="ui-input" type="search" aria-label="Search personal records" placeholder="Search titles"
      autoComplete="off" value={query} onChange={e => setQuery(e.target.value)} />
    <Section title="Personal records" count={busy ? undefined : results.length}
      aside={<Button size="sm" disabled={busy} onClick={() => setRevision(i => i + 1)}>Refresh</Button>}>
      {busy && <p role="status">Reading titles…</p>}
      {missed.length > 0 && <ErrorNote>Could not check {missed.join(', ')}. Refresh to retry.</ErrorNote>}
      {!busy && !missed.length && !results.length && <Empty title={query ? 'No matching titles' : 'No saved records yet'} />}
      {!!results.length && <List>{results.map(({id, title, kind}) => <Row key={kind + id} title={<bdi>{title}</bdi>}
        meta={collections[kind].label} side={kind === 'credential' || kind === 'setting' ?
          <Link href={collections[kind].href} prefetch={false}>Open {collections[kind].label}</Link> :
          <Button size="sm" onClick={() => setOpen({ kind, id })}>Open</Button>} />)}</List>}
    </Section>
  </>;
}
