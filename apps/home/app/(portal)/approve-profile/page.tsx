'use client';
// ONE OK. A person typed a change to their profile in an app (`/approve-profile?app=<client_id>&return=<uri>&name=<full
// name>[&first=&last=&about=]`); this sheet shows only what would change, before and after, and asks. The save is the
// profile form's own (`saveProfileFields` → `saveProfileForm`), under the person's own session: the app writes nothing
// and is given nothing. Shown without the portal's chrome (PortalLayout `focusedApproval`), and after a sign-in the
// person comes back to it (lib/app-request.ts). The public name is not a profile field and cannot be changed here.
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../../src/context/session';
import { resolveVia } from '../../../src/home/onboarding';
import { readProfileContact, saveProfileFields } from '../../../src/home/save-profile-fields';
import { BusyButton } from '../../../src/components/shared/BusyButton';
import { approveProfileRequest, approveProfileView, profileChanges, profileReturnUrl } from '../../../src/lib/profile-return';
import type { ImpactContactProfile } from '../../../src/profile-store';
import { whitelabel } from '../../../src/whitelabel/config';

export default function ApproveProfilePage() {
  return <Suspense fallback={null}><ApproveProfile /></Suspense>;
}

function ApproveProfile() {
  const { session, profile, agentAddress, refreshPersonName } = useSession();
  const search = useSearchParams()?.toString() ?? '';
  const request = useMemo(() => approveProfileRequest(search, whitelabel.relyingApps, whitelabel.brand.name), [search]);
  const via = resolveVia(profile?.credential as string | undefined, session?.via);
  const token = session?.token ?? '';

  // The profile as it is now: undefined while it is read, null when it could not be.
  const [contact, setContact] = useState<ImpactContactProfile | null | undefined>(undefined);
  const [asked, setAsked] = useState(0);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!request || !agentAddress || !token) return;
    let live = true;
    setContact(undefined);
    void readProfileContact(agentAddress as Address, via, { token }, false)
      .then((c) => { if (live) setContact(c); }, () => { if (live) setContact(null); });
    return () => { live = false; };
  }, [request, agentAddress, token, via, asked]);

  const view = approveProfileView({ request, address: agentAddress, hasSession: !!token, contact, saved });
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [view]);
  // Saved: back to the app by itself.
  useEffect(() => { if (saved && request) window.location.assign(profileReturnUrl(request.returnTo, 'saved')); }, [saved, request]);

  const sheet = { maxWidth: 460, width: '100%', margin: '6vh auto', padding: '1.5rem', lineHeight: 1.55 } as const;
  const h1 = { fontSize: '1.35rem', margin: '0 0 .9rem', outline: 'none' } as const;
  const row = { display: 'flex', gap: '.6rem', flexWrap: 'wrap', marginTop: '1rem' } as const;

  if (view === 'invalid' || !request) return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>This link is not valid</h1>
      <p><a href="/">Go to {whitelabel.brand.name}</a></p>
    </section>
  );
  const title = `${request.appName} asks to update your profile`;
  const cancel = <button type="button" className="btn-ghost" disabled={busy} onClick={() => window.location.assign(request.returnTo)}>Cancel</button>;

  // A click, so a credential that must be used to turn on private storage may ask for it here.
  const readAgain = async () => {
    if (!agentAddress || busy) return;
    setBusy(true);
    try { setContact(await readProfileContact(agentAddress as Address, via, { token }, true)); }
    catch { setAsked((n) => n + 1); }
    finally { setBusy(false); }
  };
  const save = async () => {
    if (!agentAddress || busy) return;
    setBusy(true); setError('');
    try {
      const next = await saveProfileFields(agentAddress as Address, request.fields, { token });
      await refreshPersonName(next).catch(() => undefined);
      setSaved(true);
    } catch {
      setError('That did not save, and your profile is as it was.');
    } finally { setBusy(false); }
  };

  if (view === 'saved') return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>Saved</h1>
      <p role="status">Taking you back to {request.appName}…</p>
    </section>
  );
  if (view === 'not-ready' || view === 'loading') return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>{title}</h1>
      <p role="status">{view === 'loading' ? 'Reading your profile…' : 'Your account is still being set up here. Finish that first, then ask again from the app.'}</p>
      {view === 'not-ready' && <p><a href="/">Go to {whitelabel.brand.name}</a></p>}
      <div style={row}>{cancel}</div>
    </section>
  );
  if (view === 'unreadable') return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>{title}</h1>
      <p role="alert">We could not read your profile just now, so nothing was changed.</p>
      <div style={row}>
        <BusyButton className="btn-primary" busy={busy} busyLabel="Trying…" onClick={() => void readAgain()}>Try again</BusyButton>
        {cancel}
      </div>
    </section>
  );
  if (view === 'unchanged') return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>Your profile already says this</h1>
      <p>There is nothing to change.</p>
      <div style={row}><button type="button" className="btn-primary" onClick={() => window.location.assign(profileReturnUrl(request.returnTo, 'unchanged'))}>Continue</button></div>
    </section>
  );

  const changes = profileChanges(contact ?? {}, request.fields);
  return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>{title}</h1>
      <p>Your profile is kept here, and is yours. This changes only what is listed.</p>
      <dl style={{ margin: '1rem 0' }}>
        {changes.map((c) => (
          <div key={c.key} style={{ borderLeft: '3px solid currentColor', paddingLeft: '.8rem', margin: '0 0 .9rem', overflowWrap: 'anywhere' }}>
            <dt style={{ fontSize: '.85rem', opacity: 0.75 }}>{c.label}</dt>
            <dd style={{ margin: 0 }}>
              <span style={{ opacity: 0.7 }}><span className="sr-only">Now: </span>{c.before || 'Nothing yet'}</span>
              <span aria-hidden="true"> → </span>
              <strong><span className="sr-only">After: </span>{c.after || 'Nothing'}</strong>
            </dd>
          </div>
        ))}
      </dl>
      <div style={row}>
        <BusyButton className="btn-primary" busy={busy} busyLabel="Saving…" onClick={() => void save()}>OK, save</BusyButton>
        {cancel}
      </div>
      {error && <p role="alert" style={{ marginTop: '.6rem' }}>{error} You can try again.</p>}
    </section>
  );
}
