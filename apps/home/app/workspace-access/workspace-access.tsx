'use client';
import { useEffect, useRef, useState } from 'react';
import { workspaceApprovals, type WorkspaceApprovals, type WorkspaceReview } from '@ap-home/shared/workspace-session';
import { Button, Card, PageHead, Toolbar } from '../../src/ui';
import { takeWorkspaceOwner } from '../../src/lib/app-return';
import { PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../../src/lib/private-sign-in';
import { approvedRedirect, checkReview, consentInput, declinedRedirect, permissionGroups } from '../../src/lib/workspace-consent';

async function send(action: 'list' | 'review' | 'approve' | 'withdraw', body: object, owner?: string) {
  const response = await fetch('/connect/workspace-session/' + action, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', [PRIVATE_SIGN_IN_HEADER]: PRIVATE_SIGN_IN, ...(owner && { 'x-home-agent': owner }) },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error('Access unavailable');
  return response.json();
}

export function WorkspaceAccess() {
  const expected = useRef<string | undefined>(undefined);
  const [input, setInput] = useState<ReturnType<typeof consentInput>>();
  const [review, setReview] = useState<WorkspaceReview>();
  const [approvals, setApprovals] = useState<WorkspaceApprovals>();
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState('');
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    async function start() {
      if (!attempt) expected.current = takeWorkspaceOwner();
      if (!location.search) {
        setError(false);
        try {
          const list = workspaceApprovals.parse(await send('list', {}));
          if (active) setApprovals(list);
        } catch { if (active) setError(true); }
        return;
      }
      let parsed;
      try { parsed = consentInput(location.search); }
      catch { setFinished('This request is incomplete. Start again from your workspace.'); return; }
      setInput(parsed);
      if (!parsed.request) return;
      setError(false);
      try {
        const data = checkReview(parsed.request, await send('review', { request: parsed.request }, expected.current));
        if (expected.current && expected.current !== data.owner) throw Error('Account changed');
        if (active) setReview(data);
      } catch { if (active) setError(true); }
    }
    // Avoid replacing a review with a second one on the Strict Mode remount.
    const timer = setTimeout(start, 0);
    return () => { active = false; clearTimeout(timer); };
  }, [attempt]);

  function cancel() {
    try {
      const back = input?.request && review && declinedRedirect(input.request, review, expected.current);
      if (back) return location.replace(back);
    } catch { /* An expired request cannot navigate anywhere. */ }
    setFinished('Request cancelled. You can return to the app.');
  }

  async function decide(withdraw: boolean) {
    if (busy || !input) return;
    setBusy(true);
    try {
      const { id, request } = input;
      if (withdraw) {
        const result = await send('withdraw', { client_id: id }, review?.owner);
        if (result?.withdrawn !== true) throw Error();
        setFinished('Access withdrawn. You can return to the app.');
      } else if (request && review) {
        checkReview(request, review);
        const response = await send('approve', { request, review: review.review,
          ...(review.membership && { membership: review.membership }) }, review.owner);
        location.replace(approvedRedirect(request, response));
        return;
      }
    } catch { setReview(undefined); setError(true); }
    setBusy(false);
  }

  if (finished) return <p role="status">{finished}</p>;
  async function remove(id: string) {
    if (!approvals || busy) return;
    setBusy(true);
    try {
      const result = await send('withdraw', { client_id: id }, approvals.owner);
      if (result?.withdrawn !== true) throw Error();
      setApprovals({ ...approvals, grants: approvals.grants.filter(g => g.client_id !== id) });
    } catch { setApprovals(undefined); setError(true); }
    finally { setBusy(false); }
  }
  if (!input) {
    if (error) return <div role="alert">
      <p>Home couldn’t load your approvals. <a href="/">Sign in again</a> or retry.</p>
      <Button onClick={() => retry(attempt + 1)}>Try again</Button>
    </div>;
    if (!approvals) return <p role="status">Checking your request…</p>;
    return <>
      <PageHead title="Connected workspaces" description="You can stop future access at any time. This won’t undo completed actions." />
      <details><summary>Your account</summary><code>{approvals.owner}</code></details>
      {!approvals.grants.length && <p role="status">You have no active workspace approvals.</p>}
      {approvals.grants.map(({ client_id, details, expires }) => <Card key={client_id} title={details?.clientName ?? client_id}>
        {details ? <>
          <p>{details.origin}</p>
          {details.membership && <p>Withdrawing access keeps your organization membership.</p>}
          <details><summary>Review permissions and addresses</summary>
            <p>Workspace<br /><code>{details.workspace}</code></p>
            {details.membership && <p>Organization with profile access<br /><code>{details.governor}</code></p>}
            <ul>{details.actions.map(op => <li key={op}><code>{op}</code></li>)}</ul>
          </details></> : <p>Approval details are unavailable. You can still withdraw access.</p>}
        <p>Expires {new Date(expires * 1000).toLocaleString()}</p>
        <Button disabled={busy} onClick={() => remove(client_id)}>Withdraw access for {client_id}</Button>
      </Card>)}
      <p><a href="/">Back to Home</a></p>
    </>;
  }
  if (error) return <Card>
    <p role="alert">Home couldn’t confirm access. Check that you used the account that received the invitation. If you just joined, try again to check your membership.</p>
    <Toolbar>
      {input.request && <Button variant="primary" onClick={() => retry(attempt + 1)}>Review again</Button>}
      <Button onClick={cancel}>Cancel</Button>
    </Toolbar>
  </Card>;
  if (!input.request) return <>
    <PageHead title="Withdraw access" />
    <Card>
      <p>End access for <strong>{input.id}</strong>? Pending requests will also expire.</p>
      <Toolbar>
        <Button disabled={busy} onClick={() => decide(true)}>Withdraw access</Button>
        <Button disabled={busy} onClick={cancel}>Cancel</Button>
      </Toolbar>
    </Card>
  </>;
  if (!review) return <p role="status">Checking your invitation and permissions…</p>;
  return <>
    <PageHead title={'Connect to ' + review.clientName} description={review.origin} />
    <Card>
      {review.membership === 'join' && <p>Accept your invitation to join the organization that runs this workspace as a member. You won’t get staff privileges.</p>}
      <p>Home will share your account address{review.membership && ' and proof of membership'} with {review.clientName}.
        {review.membership && ' The organization can read only the member profile you share with it.'}</p>
      <p>Allow {review.clientName} to request actions involving {permissionGroups(input.id, review.actions)} until <strong>{new Date(review.expires * 1000).toLocaleString()}</strong>?</p>
      <details>
        <summary>Review permissions and addresses</summary>
        <p>Your account<br /><code>{review.owner}</code></p>
        <p>Workspace<br /><code>{review.workspace}</code></p>
        <section>Governing organization<br /><code>{review.governor}</code></section>
        <ul>{review.actions.map(op => <li key={op}><code>{op}</code></li>)}</ul>
        <Button variant="ghost" disabled={busy} onClick={() => decide(true)}>Withdraw existing access</Button>
      </details>
      <p className="ui-meta">You can withdraw access at any time. Completed actions{review.membership && ' and your membership'} will remain in place.</p>
      <Toolbar>
        <Button disabled={busy} variant="primary" onClick={() => decide(false)}>
          {review.membership === 'join' ? 'Join and allow access' : review.membership === 'renew' ? 'Renew and allow access' : 'Allow access'}
        </Button>
        <Button disabled={busy} onClick={cancel}>Cancel</Button>
      </Toolbar>
      {busy && <p role="status">Confirming your choice…</p>}
    </Card>
  </>;
}
