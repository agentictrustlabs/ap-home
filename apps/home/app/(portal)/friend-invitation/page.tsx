'use client';
// BE FRIENDS WHEN THEY ACCEPT — opened by an app right after it sent a friend invitation by email
// (`/friend-invitation?t=<token>&from=<app>`). The invitation itself carries no authority; this is the inviter's own
// half of the friendship, signed now (src/home/friend-invitation.ts), so accepting makes them friends in one step.
// "Not now" leaves the invitation as it was: they become friends when the inviter adds them back by hand.
import { useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../../src/context/session';
import { resolveVia, signHashFor } from '../../../src/home/onboarding';
import { sentInvitation, signInvitationHalf, type SentInvitation } from '../../../src/home/friend-invitation';

import { whitelabel } from '../../../src/whitelabel/config';
import { finishApprovalWindow } from '../../../src/lib/approval-window';

export default function FriendInvitationPage() {
  const { session, agentAddress, profile } = useSession();
  const [inv, setInv] = useState<SentInvitation | null>(null);
  const [app, setApp] = useState('the app');
  const [state, setState] = useState<'loading' | 'ready' | 'signing' | 'done' | 'deferred' | 'error'>('loading');
  const [returnTo, setReturnTo] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    let active = true;
    setInv(null); setState('loading'); setReturnTo('');
    if (!session || !agentAddress) return;
    const q = new URLSearchParams(window.location.search);
    const token = q.get('t') ?? '';
    const from = (q.get('from') ?? '').trim();
    if (from) setApp(from === 'seed-reader' ? 'Seed Bible' : from);
    const back = q.get('return');
    const client = whitelabel.relyingApps.find(a => a.client_id === 'family-field');
    if (from === 'Family Field' && back && client?.redirect_uris.includes(back)) setReturnTo(back);
    void sentInvitation(session, token)
      .then((found) => {
        if (!active) return;
        if (!found) throw new Error('This invitation is not one of yours, or it has expired.');
        if (found.acceptedBy && found.contextOrg && from === 'Family Field') throw new Error(`${found.email} has already accepted the email invitation. Open Invitations in Family Field to continue with household access.`);
        if (found.acceptedBy) throw new Error(`${found.email} has already accepted — add them back from your friends.`);
        setInv(found);
        setState('ready');
      })
      .catch((e: unknown) => { if (!active) return; setMsg(e instanceof Error ? e.message : String(e)); setState('error'); });
    return () => { active = false; };
  }, [session?.token, agentAddress]);

  const householdInvite = !!inv?.contextOrg && app === 'Family Field';
  const finish = (outcome: 'done' | 'deferred') => {
    setState(outcome);
    if (householdInvite && returnTo && inv) {
      if (finishApprovalWindow(window, {
        targetOrigin: new URL(returnTo).origin,
        message: { type: 'ap-friend-invitation', token: inv.token, household: inv.contextOrg, outcome },
        onStillOpen: () => {},
      })) return;
    }
    setTimeout(() => window.close(), outcome === 'done' ? 1200 : 0);
  };

  const sign = async () => {
    if (!inv || !session || !agentAddress) return;
    setState('signing');
    try {
      const signHash = await signHashFor(resolveVia(profile?.credential, session.via), agentAddress as Address, { token: session.token });
      const out = await signInvitationHalf({ session, token: inv.token, expiresAt: inv.expiresAt, signHash });
      if (!out.ok) throw new Error(out.error);
      finish('done');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
      setState('error');
    }
  };

  return (
    <div style={{ maxWidth: 440, margin: '6vh auto', padding: '0 20px' }} data-testid="friend-invitation">
      <h1 style={{ fontSize: 20, marginBottom: 6 }}>{state === 'done' ? 'Friendship approval saved' : state === 'deferred' ? 'Friendship approval deferred' : 'Be friends when they accept?'}</h1>
      {state === 'loading' && <p>Getting it ready…</p>}
      {(state === 'ready' || state === 'signing') && inv && (
        <>
          <p style={{ opacity: 0.8, marginTop: 0 }}>
            {app} sent your invitation to <b>{inv.email}</b>. Approve now to become friends when they accept.
          </p>
          <p style={{ opacity: 0.7, fontSize: 14 }}>
            Friends can see your profile (your name, photo and the line about you). This holds only for whoever accepts this one invitation, and you can remove them as a friend at any time.
          </p>
          {householdInvite && <p><strong>Household access comes next.</strong> After they accept the email, open Invitations in Family Field and choose <strong>Approve family invitation</strong>. They can then accept the household invitation in their own Home.</p>}
          <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
            <button type="button" className="btn primary" disabled={state === 'signing'} onClick={() => void sign()} data-testid="friend-invitation-yes">
              {state === 'signing' ? 'Saving…' : 'Yes, be friends when they accept'}
            </button>
            <button type="button" className="btn" disabled={state === 'signing'} onClick={() => finish('deferred')}>Not now</button>
          </div>
        </>
      )}
      {state === 'done' && <p style={{ fontWeight: 600 }} data-testid="friend-invitation-done">You will be friends when they accept.{householdInvite ? ' Return to Family Field to track the household invitation.' : ''}</p>}
      {state === 'deferred' && <p role="status">The email invitation is still pending. You can approve the friendship later.</p>}
      {(state === 'done' || state === 'deferred' || state === 'error') && returnTo && <p><a href={returnTo}>Return to Family Field</a></p>}
      {state === 'error' && (
        <>
          <p role="alert">{msg}</p>
          <button type="button" className="btn" onClick={() => window.close()}>Close</button>
        </>
      )}
    </div>
  );
}
