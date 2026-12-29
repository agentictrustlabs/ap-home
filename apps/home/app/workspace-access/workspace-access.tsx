'use client';
import { useEffect, useState } from 'react';
import { workspaceApprovals, type WorkspaceApprovals, type WorkspaceReview } from '@ap-home/shared/workspace-session';
import { PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../../src/lib/private-sign-in';
import { approvedRedirect, checkReview, consentInput } from '../../src/lib/workspace-consent';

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
        const data = checkReview(parsed.request, await send('review', { request: parsed.request }));
        if (active) setReview(data);
      } catch { if (active) setError(true); }
    }
    // Avoid replacing a review with a second one on the Strict Mode remount.
    const timer = setTimeout(start, 0);
    return () => { active = false; clearTimeout(timer); };
  }, [attempt]);

  async function decide(withdraw: boolean) {
    if (busy || !input) return;
    setBusy(true);
    try {
      const { id, request } = input;
      if (withdraw) {
        const result = await send('withdraw', { client_id: id }, review?.owner);
        if (result?.withdrawn !== true) throw Error();
        setFinished('Access withdrawn. Return to your workspace or close this tab.');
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
  const button = { padding: '.65rem 1rem', margin: '0 .5rem .75rem 0', borderRadius: 8, cursor: 'pointer' };
  if (!input) {
    if (error) return <div role="alert">
      <p>Home couldn’t load your workspace approvals. Check your <a href="/private-agent" target="_blank" rel="noopener noreferrer">private sign-in</a> and try again.</p>
      <button style={button} onClick={() => retry(attempt + 1)}>Try again</button>
    </div>;
    if (!approvals) return <p role="status">Checking your request…</p>;
    return <>
      <p>Reserved account<br /><code>{approvals.owner}</code></p>
      <p>These approvals cover registered workspaces on this Home. Each action still requires a live access check. Withdrawal stops future use without a transaction.</p>
      {!approvals.grants.length && <p role="status">No unexpired workspace approvals found.</p>}
      {approvals.grants.map(({ client_id, details, expires }) => <section key={client_id}>
        <h2>{details?.clientName ?? client_id}</h2>
        {details ? <><p>{details.origin}<br /><code>{details.workspace}</code></p>
          {details.membership && <p>Profile access for <code>{details.governor}</code>. Withdrawing workspace access keeps your organization membership.</p>}
          <ul>{details.actions.map(op => <li key={op}><code>{op}</code></li>)}</ul></>
          : <p>Approval details are unavailable. You can still withdraw access.</p>}
        <p>Expires {new Date(expires * 1000).toLocaleString()}</p>
        <button style={button} disabled={busy} onClick={() => remove(client_id)}>Withdraw access for {client_id}</button>
      </section>)}
      <p><a href="/">Back to Home</a></p>
    </>;
  }
  return <>
    {error && <div role="alert">
      <p>Home could not confirm access. If you accepted an invitation, review again to check your membership. Check that you’re signed in to the right private agent and that this workspace supports it.</p>
      <p><a href="/private-agent" target="_blank" rel="noopener noreferrer">Open private sign-in</a> in another tab, then return here.</p>
      {input.request && <button style={button} onClick={() => retry(attempt + 1)}>Review again</button>}
    </div>}
    {!input.request ? <>
      <p>End this private account’s access for client <strong>{input.id}</strong> on this Home. Requests still awaiting approval will also expire.</p>
      <button style={button} disabled={busy} onClick={() => decide(true)}>Withdraw access</button>
    </> : review ? <>
      <h2>{review.clientName}</h2>
      <p>Allow <strong>{review.origin}</strong> to request the following actions until <strong>{new Date(review.expires * 1000).toLocaleString()}</strong>?</p>
      <ul>{review.actions.map(op => <li key={op}><code>{op}</code></li>)}</ul>
      {review.membership && <section>
        <h3>{review.membership === 'join' ? 'Join the governing organization' : 'Renew profile access'}</h3>
        <p>Organization<br /><code>{review.governor}</code></p>
        {review.membership === 'join' && <p>Accept the invitation to become a member. This gives you no staff privileges.</p>}
        <p>You allow this organization to read only the member profile you share with it until the time shown above.
          Your membership continues after this access expires or you withdraw workspace access.</p>
      </section>}
      <p>Home shares your reserved address and proof of membership in the governing organization for access checks. Your account stays undeployed.</p>
      <details><summary>Check the addresses</summary>
        <p>Your account<br /><code>{review.owner}</code></p>
        <p>Workspace<br /><code>{review.workspace}</code></p>
        <p>Governing organization<br /><code>{review.governor}</code></p>
      </details>
      <p>You can withdraw access here at any time. This won’t undo completed actions.</p>
      <button disabled={busy} style={{ ...button, background: '#164f47', color: 'white' }} onClick={() => decide(false)}>
        {review.membership === 'join' ? 'Join and allow access' : review.membership === 'renew' ? 'Renew and allow access' : 'Allow access'}
      </button>
      <button disabled={busy} style={button} onClick={() => decide(true)}>Withdraw existing access</button>
    </> : !error && <p role="status">Confirming your private account…</p>}
    <button style={button} disabled={busy} onClick={() => setFinished('Request cancelled. You can close this tab.')}>Cancel</button>
  </>;
}
