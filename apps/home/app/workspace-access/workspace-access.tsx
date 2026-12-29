'use client';
import { useEffect, useState } from 'react';
import type { WorkspaceReview } from '@ap-home/shared/workspace-session';
import { PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../../src/lib/private-sign-in';
import { approvedRedirect, checkReview, consentInput } from '../../src/lib/workspace-consent';

async function send(action: 'review' | 'approve' | 'withdraw', body: object) {
  const response = await fetch('/connect/workspace-session/' + action, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', [PRIVATE_SIGN_IN_HEADER]: PRIVATE_SIGN_IN },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error('Access unavailable');
  return response.json();
}

export function WorkspaceAccess() {
  const [input, setInput] = useState<ReturnType<typeof consentInput>>();
  const [review, setReview] = useState<WorkspaceReview>();
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState('');
  const [error, setError] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    async function start() {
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
        const result = await send('withdraw', { client_id: id });
        if (result?.withdrawn !== true) throw Error();
        setFinished('Access withdrawn. Return to your workspace or close this tab.');
      } else if (request && review) {
        checkReview(request, review);
        const response = await send('approve', { request, review: review.review });
        location.replace(approvedRedirect(request, response));
        return;
      }
    } catch { setReview(undefined); setError(true); }
    setBusy(false);
  }

  if (finished) return <p role="status">{finished}</p>;
  if (!input) return <p role="status">Checking your request…</p>;
  const button = { padding: '.65rem 1rem', margin: '0 .5rem .75rem 0', borderRadius: 8, cursor: 'pointer' };
  return <>
    {error && <div role="alert">
      <p>Home could not confirm access. Check that you’re signed in to the right private agent and that this workspace supports it.</p>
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
      <p>Home shares your reserved address and proof of membership in the governing organization for access checks. Your account stays undeployed.</p>
      <details><summary>Check the addresses</summary>
        <p>Your account<br /><code>{review.owner}</code></p>
        <p>Workspace<br /><code>{review.workspace}</code></p>
        <p>Governing organization<br /><code>{review.governor}</code></p>
      </details>
      <p>You can withdraw access here at any time. This won’t undo completed actions.</p>
      <button disabled={busy} style={{ ...button, background: '#164f47', color: 'white' }} onClick={() => decide(false)}>Allow access</button>
      <button disabled={busy} style={button} onClick={() => decide(true)}>Withdraw existing access</button>
    </> : !error && <p role="status">Confirming your private account…</p>}
    <button style={button} disabled={busy} onClick={() => setFinished('Request cancelled. You can close this tab.')}>Cancel</button>
  </>;
}
