'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReservedSession } from '../../home/private-sign-in';
import { estateMember, memberSupported, type MemberState } from '../../home/person-membership';
import { Button, Card, Chip, Toolbar } from '../../ui';

type Props = { session: ReservedSession; summary?: boolean };
type Action = 'check' | 'request' | 'download';
// A wallet or passkey person is asked for this signature once per sign-in, right after it, without finding a button.
// It is still a request only they can sign. Only the session's end time is kept, and only in this tab.
const ASKED = 'ap.estate-member.asked';
function firstAsk(expires?: number) {
  try {
    if (!expires || expires - Date.now() / 1000 < 300 || document.visibilityState !== 'visible' ||
        sessionStorage.getItem(ASKED) === String(expires)) return false;
    sessionStorage.setItem(ASKED, String(expires));
    return true;
  } catch { return false; }
}
type State = MemberState | 'checking' | 'trouble';

const labels: Record<State, string> = {
  checking: 'Checking…', ready: 'Verified now', pending: 'Pending', approval: 'Your approval needed',
  expired: 'Expired', revoked: 'Revoked', suspended: 'Suspended', unavailable: 'Unavailable', trouble: 'Couldn’t verify',
};
const details: Record<State, string> = {
  checking: 'Your agent is checking with the estate.',
  ready: 'The estate confirmed your membership. Your agent saved the signed credential in your vault.',
  pending: 'Your request is still being processed. Check again in a moment.',
  approval: 'Approve a private request to the estate to get this credential.',
  revoked: 'The estate revoked this credential. It can no longer prove membership.',
  suspended: 'The estate suspended this credential. It can’t prove membership during the suspension.',
  expired: 'The credential is past its expiration date.',
  unavailable: 'Estate Member is unavailable for this account right now.',
  trouble: 'Home could not confirm the credential’s current status. Check again before using it.',
};

export function ReservedEstateMember({ session, summary }: Props) {
  if (!memberSupported()) return summary ? null : <div className="home-unavailable" role="group" aria-disabled="true">
    <Card title="Estate Member" head={<Chip>Unavailable</Chip>}><p>{details.unavailable}</p></Card>
  </div>;
  return <Member key={session.agent + '/' + session.method + '/' + session.expires} session={session} summary={summary} />;
}

function Member({ session: { agent, method, expires }, summary }: Props) {
  const session = useMemo(() => ({ agent, method, expires }), [agent, method, expires]);
  const [view, setView] = useState<{state: State; validUntil?: string}>({ state: 'checking' });
  const [busy, setBusy] = useState<Action>();
  const [notice, setNotice] = useState('');
  const [shortSession, setShortSession] = useState(false);
  const retries = useRef(0);
  const current = useRef<AbortController | null>(null);
  const run = useCallback(async (action: Action) => {
    if (current.current) return;
    const operation = new AbortController();
    current.current = operation;
    setBusy(action);
    setNotice('');
    try {
      let result = await estateMember(session, operation.signal, action);
      if (action === 'check' && result.state === 'approval' && !operation.signal.aborted && firstAsk(session.expires)) {
        setBusy('request');
        // Declined, or the browser wants a click first: read the true state again and leave the button.
        result = await estateMember(session, operation.signal, 'request')
          .catch(() => estateMember(session, operation.signal, 'check'));
      }
      if (!operation.signal.aborted) setView(result);
    } catch (error) {
      if (!operation.signal.aborted) {
        setView({ state: 'trouble' });
        if (action === 'request') setNotice(error instanceof Error && error.message === 'membership_signer'
          ? 'Select the account and network you used to sign in, then check again.'
          : 'The request was not confirmed. Check again before making a new request.');
        if (action === 'download') setNotice('The file was not downloaded.');
      }
    } finally {
      if (current.current === operation) {
        current.current = null;
        setBusy(undefined);
      }
    }
  }, [session]);

  useEffect(() => {
    // Defer until mounted so a discarded render cannot start an automatic
    // issuance or open a device prompt.
    let active = true;
    queueMicrotask(() => { if (active) void run('check'); });
    return () => {
      active = false;
      current.current?.abort();
      current.current = null;
    };
  }, [run]);

  useEffect(() => {
    // A pending status can be collected without a second device approval.
    // Stop after two reads. Manual checks remain available.
    if (view.state !== 'pending' || busy || retries.current >= 2) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== 'visible') return;
      retries.current++;
      void run('check');
    }, retries.current ? 8000 : 3000);
    return () => window.clearTimeout(timer);
  }, [view, busy, run]);

  useEffect(() => {
    if (!expires) return;
    const timer = window.setTimeout(() => setShortSession(true), Math.max(0, (expires - 300) * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires]);

  const state = busy ? 'checking' : view.state;
  const renew = state === 'approval' && shortSession;
  const title = renew ? 'Session ending' : busy === 'request' ? 'Requesting…' : labels[state];
  const status = <Chip tone={state === 'ready' ? 'ok' : state === 'revoked' ? 'danger' :
    state === 'suspended' || state === 'expired' || state === 'trouble' ? 'warn' : undefined}>{title}</Chip>;
  const approval = state === 'approval' || busy === 'request';

  if (summary) return <div role="status" className="ui-toolbar" style={{ marginBottom: 'var(--sp-4)' }}>
    <strong>Estate Member</strong> {status}
    {busy === 'request' && <span>Approve it in your {method === 'siwe-eoa' ? 'wallet' : 'passkey prompt'}.</span>}
    <a href="/credentials">{approval && !renew ? 'Review request' : 'View credentials'} →</a>
  </div>;

  return <Card title="Estate Member" head={<span role="status">{status}</span>} testId="reserved-estate-member">
    {renew ? <p>The request needs five minutes left in this session. Sign out and sign back in to request Estate Member.</p> : approval ? <>
      <p>{method === 'siwe-eoa' ? 'MetaMask or another Ethereum app verified your sign-in.' : 'Your passkey verified your sign-in.'}
        {' '}Use {method === 'siwe-eoa' ? 'the same account' : 'that passkey'} to sign a separate request for Estate Member.</p>
      <p>The estate at <bdi>{location.host}</bdi> receives your agent’s account setup details and proof of control. Your membership stays private.
        This signature does not authorize payments, deploy your account or send a transaction.</p>
    </> : <p>{details[state]}</p>}
    {state === 'ready' && view.validUntil && <>
      <p>Issued by <bdi>{location.host}</bdi>. Valid until <time dateTime={view.validUntil}>{new Date(view.validUntil).toLocaleDateString()}</time>.
        {' '}Keep the downloaded file private. It identifies your agent and its membership.</p>
    </>}
    {notice && <p role="alert">{notice}</p>}
    {state !== 'unavailable' && <Toolbar>
      {approval && !renew && <Button variant="primary" disabled={!!busy} onClick={() => void run('request')}>Request Estate Member</Button>}
      {(state === 'ready' || busy === 'download') &&
        <Button variant="primary" disabled={!!busy} onClick={() => void run('download')}>Download credential</Button>}
      <Button disabled={!!busy || state === 'checking'} onClick={() => void run('check')}>Check again</Button>
    </Toolbar>}
  </Card>;
}
