'use client';

import { useEffect, useRef, useState } from 'react';
import { addr, command, reply, privateDisplayName, type PrivateAgentAction, type PrivateGrant, type PrivateMethod } from '@ap-home/shared/private-agent';
import { PRIVATE_AGENT_PATH, PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../lib/private-sign-in';
import { requestPerson } from '../home/person-request';
import { Button, Card, ErrorNote, KeyValue, Section, Toolbar } from '../ui';

type Props = { defaultName?: string; agent: string; method: PrivateMethod; verifiedInitialGrants?: PrivateGrant[] };
const seconds = () => Math.floor(Date.now() / 1000);
const time = (s: number) => new Date(s * 1000).toLocaleTimeString();
const clean = (s: string) => s.trim().toLowerCase();

async function send(agent: string, action: PrivateAgentAction) {
  if (action.action === 'delegate' || action.action === 'withdraw' || action.action === 'read') {
    const result = await requestPerson(addr.parse(agent), { op: 'personal.grant', command: action });
    if (!('op' in result) || result.op !== 'personal.grant') throw Error('private_action_mismatch');
    return result.result;
  }
  if (action.action !== 'summary') throw Error('private_action_mismatch');
  const r = await fetch('/connect/private-agent', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
    headers: { 'content-type': 'application/json', [PRIVATE_SIGN_IN_HEADER]: PRIVATE_SIGN_IN, 'x-home-agent': addr.parse(agent) },
    body: JSON.stringify(command.parse(action)),
  });
  if (!r.ok) throw Error('private_action_unconfirmed');
  const answer = reply.parse(await r.json());
  if (answer.action !== action.action) throw Error('private_action_mismatch');
  return answer;
}

export function PrivateAgentActions(props: Props) {
  return <GrantActions key={props.agent + props.method} {...props} />;
}

function GrantActions({ agent, method, defaultName, verifiedInitialGrants }: Props) {
  const [grants, setGrants] = useState<PrivateGrant[] | undefined>(() =>
    verifiedInitialGrants?.filter(g => g.expires > seconds()));
  const [recipient, setRecipient] = useState(''), [review, setReview] = useState('');
  const [name, setName] = useState(defaultName ?? '');
  const priorName = useRef(defaultName);
  useEffect(() => {
    // Drop a profile suggestion when access ends. Preserve a name the owner typed.
    if (priorName.current && name === priorName.current && defaultName !== priorName.current) {
      setReview('');
      setName('');
    }
    priorName.current = defaultName;
  }, [defaultName, name]);
  const [owner, setOwner] = useState(''), [grant, setGrant] = useState(''), [remove, setRemove] = useState('');
  const [display, setDisplay] = useState(''), [notice, setNotice] = useState(''), [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const canShare = method === 'email';
  async function run(work: () => Promise<void>, failure: string) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setNotice(''); setDisplay('');
    try { await work(); } catch { setError(failure); }
    finally { locked.current = false; setBusy(false); }
  }
  const refresh = () => run(async () => {
    setGrants(undefined);
    const r = await send(agent, { action: 'summary' });
    if (r.action !== 'summary' || r.agent !== agent || r.method !== method || r.expires <= seconds())
      throw Error('private_session_mismatch');
    setGrants(r.grants.filter(g => g.expires > seconds()));
  }, 'Could not check your grants. You can still try withdrawing by ID or sign in again.');
  useEffect(() => {
    if (!canShare) return;
    if (verifiedInitialGrants === undefined) void refresh();
    const timer = window.setInterval(() => {
      setGrants(list => list?.some(g => g.expires <= seconds()) ? list.filter(g => g.expires > seconds()) : list);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [agent, method]);

  const withdraw = (id: string) => run(async () => {
    const grant = clean(id);
    await send(agent, command.parse({ action: 'withdraw', grant }));
    setGrants(list => list?.filter(g => g.grant !== grant));
    setRemove(''); setNotice('Grant withdrawn. Any copy the recipient already read stays with them.');
  }, 'Withdrawal could not be confirmed. Check the ID and refresh your grants.');
  const issue = () => run(async () => {
    const delegate = addr.parse(review);
    setReview('');
    const r = await send(agent, { action: 'delegate', delegate, displayName: name.trim(), confirm: true });
    if (r.action !== 'delegate' || r.record.delegate !== delegate || r.record.expires <= seconds() ||
        r.record.expires > seconds() + 905) throw Error('private_grant_mismatch');
    setName(''); setRecipient(''); setGrants(list => [r.record, ...(list || [])]);
    setNotice('Grant created. Send your address and the grant ID privately to the recipient.');
  }, 'Grant could not be confirmed. Check the recipient and your current grants before trying again.');
  const read = () => run(async () => {
    const input = command.parse({ action: 'read', owner: clean(owner), grant: clean(grant) });
    const r = await send(agent, input);
    if (r.action !== 'read' || !r.displayName.trim()) throw Error('private_name_unavailable');
    setDisplay(r.displayName); setGrant(''); setOwner('');
  }, 'No display name was returned. Check the owner address, grant ID and your access. The grant may have expired or been used.');

  return <>
    {canShare && <Section title="Share your display name">
      <p>Give another private agent one read of your display name. The grant expires after 15 minutes.</p>
      <Card>
        {review ? <>
          <KeyValue rows={[
            ['Display name', <bdi>{name.trim()}</bdi>], ['Recipient', review], ['Access', 'Read your private display name once'], ['Expires', '15 minutes after approval'],
          ]} />
          <p>Home’s private service receives your account setup details and proof of control to verify this grant.
            The recipient gets only your display name. Approving sends no transaction.</p>
          <Toolbar>
            <Button disabled={busy} variant="primary" onClick={() => void issue()}>Approve one read</Button>
            <Button disabled={busy} onClick={() => setReview('')}>Cancel</Button>
          </Toolbar>
        </> : <form onSubmit={e => {
          e.preventDefault();
          setError(''); setNotice('');
          const target = clean(recipient);
          if (!addr.safeParse(target).success || target === agent) return setError('Enter another private agent’s address.');
          if (grants?.some(g => g.delegate === target)) return setError('That agent already has a grant. Refresh or withdraw it first.');
          if (!privateDisplayName.safeParse(name.trim()).success) return setError('Enter a display name without control characters.');
          setReview(target);
        }}>
          <label>Display name to share
            <input className="ui-input" required autoComplete="off" value={name} maxLength={160}
              placeholder="Your preferred name" disabled={busy} onChange={e => setName(e.target.value)} />
          </label>
          <p>This name is your choice. It does not register a public name.</p>
          <label>Recipient agent address
            <input className="ui-input" required autoComplete="off" spellCheck={false} value={recipient}
              placeholder="0x…" disabled={busy} onChange={e => setRecipient(e.target.value)} />
          </label>
          <Button type="submit" disabled={busy || !grants}>Review grant</Button>
        </form>}
      </Card>
    </Section>}
    {canShare && <Section title="Display name grants you issued" aside={<Button size="sm" disabled={busy} onClick={() => void refresh()}>Refresh</Button>}>
      {grants?.length === 0 && <p>No active grants.</p>}
      {!!grants?.length && <p>Share these details privately. The recipient can use <a href={PRIVATE_AGENT_PATH}>private sign-in</a>.</p>}
      {grants?.map(g => <Card key={g.grant}>
        <KeyValue rows={[['Recipient', g.delegate], ['Your address', agent], ['Grant ID', g.grant], ['Expires', time(g.expires)]]} />
        <Toolbar>
          <Button disabled={busy} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(['Owner agent address', agent, 'Grant ID', g.grant].join('\n'));
            setNotice('Owner address and grant ID copied. Send them only to the recipient.');
          }, 'Could not copy. Select the address and grant ID above.')}>Copy grant details</Button>
          <Button variant="danger" disabled={busy} onClick={() => void withdraw(g.grant)}>Withdraw grant</Button>
        </Toolbar>
      </Card>)}
      <details>
        <summary>Withdraw by grant ID</summary>
        <form onSubmit={e => { e.preventDefault(); void withdraw(remove); }}>
          <label>Grant ID to withdraw
            <input className="ui-input" required autoComplete="off" spellCheck={false} value={remove}
              placeholder="0x…" disabled={busy} onChange={e => setRemove(e.target.value)} />
          </label>
          <Button type="submit" variant="danger" disabled={busy}>Withdraw by ID</Button>
        </form>
      </details>
    </Section>}
    <Section title="Use a display name grant">
      <p>Paste the owner’s address and grant ID from your private conversation. Home checks the grant when you read the name. This uses its only read.</p>
      <Card>
        {display ? <>
          <KeyValue rows={[['Display name', <bdi>{display}</bdi>]]} />
          <Button onClick={() => setDisplay('')}>Clear name</Button>
        </> : <form onSubmit={e => { e.preventDefault(); void read(); }}>
          <label>Owner agent address
            <input className="ui-input" required autoComplete="off" spellCheck={false}
              value={owner} placeholder="0x…" disabled={busy} onChange={e => setOwner(e.target.value)} />
          </label>
          <label>Grant ID
            <input className="ui-input" required autoComplete="off" spellCheck={false}
              value={grant} placeholder="0x…" disabled={busy} onChange={e => setGrant(e.target.value)} />
          </label>
          <Button type="submit" disabled={busy}>Read display name once</Button>
        </form>}
      </Card>
    </Section>
    {busy && <p role="status">Checking access…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <ErrorNote>{error} <a href={PRIVATE_AGENT_PATH}>Private sign-in</a></ErrorNote>}
  </>;
}
