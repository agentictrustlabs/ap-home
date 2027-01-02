'use client';
// ONE OK. A person chose their public name in an app (`/approve-name?app=<client_id>&return=<uri>&name=<label>`); this
// sheet shows it once, says what saying yes means, and asks. No editor and no settings: a name that cannot be had goes
// back to the app, which asks again. The claim is the Naming page's own (EstatePaysName, claimPersonName), signed by
// the person's own credential as ever; this page adds no authority, only fewer steps. Shown without the portal's
// chrome (PortalLayout `focusedApproval`), and after a sign-in the person comes back to it (lib/app-request.ts).
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../../src/context/session';
import { resolveVia } from '../../../src/home/onboarding';
import { claimPersonName } from '../../../src/home/claim-person-name';
import { usePersonNameRoute } from '../../../src/components/portal/naming/CommonsNameCard';
import { EstatePaysName, type PlainNameState } from '../../../src/components/portal/naming/EstatePaysName';
import { BusyButton } from '../../../src/components/shared/BusyButton';
import { isPricedTld } from '../../../src/lib/naming-price';
import { CONNECT_DOMAIN, NEW_PERSON_TLD, nameLabel } from '../../../src/lib/domain';
import { approveNameRequest, approveNameView, nameTakenReturnUrl, namingReturnUrl } from '../../../src/lib/naming-return';
import { approveNameState, fetchNameCheck, type NameCheck } from '../../../src/lib/name-check';
import { whitelabel } from '../../../src/whitelabel/config';

const OK = 'OK, make this my name', SETTING = 'Setting your name…';

export default function ApproveNamePage() {
  return <Suspense fallback={null}><ApproveName /></Suspense>;
}

function ApproveName() {
  const { session, profile, agentName, agentAddress, agentDeployed } = useSession();
  const search = useSearchParams()?.toString() ?? '';
  const request = useMemo(() => approveNameRequest(search, whitelabel.relyingApps, whitelabel.brand.name), [search]);
  const route = usePersonNameRoute(NEW_PERSON_TLD);
  const via = resolveVia(profile?.credential as string | undefined, session?.via);
  const view = approveNameView({ request, heldName: agentName, address: agentAddress, deployed: agentDeployed, route, priced: isPricedTld(NEW_PERSON_TLD) });

  // Focus lands on the heading, and again when the sheet changes what it is saying.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [view]);

  const [state, setState] = useState<PlainNameState>('checking');
  // The naming service's whole answer for this name and this person (`/connect/name-check`): OK waits for its yes.
  const [check, setCheck] = useState<NameCheck | null>(null);
  const onDeskState = useCallback((s: PlainNameState, c?: NameCheck) => { setState(s); if (c) setCheck(c); }, []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [going, setGoing] = useState(false);
  const back = useCallback((name: string) => { if (!request) return; setGoing(true); window.location.assign(namingReturnUrl(request.returnTo, nameLabel(name))); }, [request]);

  // A name claimed on this chain: the same check, asked here (the name desk's component asks it itself).
  const local = view === 'confirm' && route === 'local';
  const label = request?.label ?? '';
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!local || !label) return;
    let live = true;
    setState('checking');
    void fetchNameCheck(label, agentAddress).then((c) => { if (live) { setCheck(c); setState(approveNameState(c)); } });
    return () => { live = false; };
  }, [local, label, agentAddress, asked]);
  const claimLocal = async () => {
    if (!agentAddress || busy || state !== 'free') return;
    setBusy(true); setError('');
    try {
      const r = await claimPersonName(agentAddress as Address, via, session?.token ?? null, label);
      if (r.ok) { back(r.name); return; }
      // Refused after a yes: the naming service's sentence for it now, never the claim's raw text.
      setError('That did not work, and nothing was changed.');
      setAsked((n) => n + 1);
    } catch { setError('That did not work, and nothing was changed.'); }
    finally { setBusy(false); }
  };

  const sheet = { maxWidth: 460, width: '100%', margin: '6vh auto', padding: '1.5rem', lineHeight: 1.55 } as const;
  const h1 = { fontSize: '1.35rem', margin: '0 0 .9rem', outline: 'none' } as const;
  const row = { display: 'flex', gap: '.6rem', flexWrap: 'wrap', marginTop: '1rem' } as const;

  if (view === 'invalid' || !request) return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>This link is not valid</h1>
      <p><a href="/">Go to {whitelabel.brand.name}</a></p>
    </section>
  );
  const cancel = <button type="button" className="btn-ghost" disabled={busy || going} onClick={() => window.location.assign(request.returnTo)}>Cancel</button>;
  const address = `${request.label}.${CONNECT_DOMAIN}`;

  if (view === 'already') {
    const held = nameLabel(agentName ?? '');
    return (
      <section style={sheet}>
        <h1 ref={heading} tabIndex={-1} style={h1}>Your public name is already {held}</h1>
        <p>A public name cannot be changed, so {request.appName} will use this one.</p>
        <div style={row}><button type="button" className="btn-primary" disabled={going} onClick={() => back(held)}>Continue</button></div>
      </section>
    );
  }
  if (view === 'not-ready' || view === 'elsewhere' || view === 'loading') return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>{request.appName} asks to set your public name</h1>
      <p role="status">{view === 'loading' ? 'Checking…'
        : view === 'not-ready' ? 'Your account is still being set up here. Finish that first, then ask again from the app.'
        : 'Your name cannot be set from this page.'}</p>
      {view === 'elsewhere' && <p><a href={`/naming?${new URLSearchParams({ app: request.clientId, return: request.returnTo, suggest: request.label })}`}>Choose it on the Naming page</a></p>}
      {view === 'not-ready' && <p><a href="/">Go to {whitelabel.brand.name}</a></p>}
      <div style={row}>{cancel}</div>
    </section>
  );

  const taken = state === 'taken';
  const settling = state === 'working' || going;
  return (
    <section style={sheet}>
      <h1 ref={heading} tabIndex={-1} style={h1}>{request.appName} asks to set your public name</h1>
      <p style={{ fontSize: '1.5rem', fontWeight: 700, overflowWrap: 'anywhere', margin: '0 0 .2rem' }}>{request.label}</p>
      <p style={{ margin: '0 0 1rem', overflowWrap: 'anywhere' }}>Your address will be <strong>{address}</strong></p>
      {!taken && <p>This is permanent: it cannot be changed later, and anyone can see it.</p>}
      {taken && <p role="alert">{check && !check.claimable ? check.message : `${request.label} can't be used as a name here. Choose another name.`}</p>}
      {going && <p role="status">Your name is set. Taking you back to {request.appName}…</p>}
      {!going && route === 'commons' && agentAddress && (
        <EstatePaysName owner={agentAddress as Address} via={via} token={session?.token ?? null} tld={NEW_PERSON_TLD} label={request.label} available={false}
          onDone={back} plain={{ ok: OK, busy: SETTING, onState: onDeskState }} />
      )}
      {!going && !local && state === 'unknown' && <p role="alert">{check?.message ?? 'We could not check this name just now. Try again in a moment.'}</p>}
      {!going && local && !taken && (
        <div>
          {state === 'checking' && <p role="status">Checking…</p>}
          {state === 'unknown' && <><p role="alert">{check?.message ?? 'We could not check this name just now. Try again in a moment.'}</p><p><button type="button" className="btn-ghost" onClick={() => setAsked((n) => n + 1)}>Check again</button></p></>}
          <BusyButton className="btn-primary" busy={busy} busyLabel={SETTING} disabled={state !== 'free' || busy} onClick={() => void claimLocal()}>{OK}</BusyButton>
          {error && <p role="alert" style={{ marginTop: '.6rem' }}>{error} You can try again.</p>}
        </div>
      )}
      {!settling && (
        <div style={row}>
          {(taken || state === 'stopped') && <button type="button" className={taken ? 'btn-primary' : 'btn-ghost'} onClick={() => window.location.assign(nameTakenReturnUrl(request.returnTo, request.label, check && !check.claimable ? check.reason : null))}>Choose another name</button>}
          {cancel}
        </div>
      )}
    </section>
  );
}
