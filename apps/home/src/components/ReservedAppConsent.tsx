'use client';
// Spec 471 step 2. Open an app without an account on the network, and see or stop the apps opened that way.
import { useEffect, useRef, useState } from 'react';
import { allowApp, allowedApps, continueApp, reviewApp, withdrawApp, type AppReview } from '../home/app-access';
import type { ReservedSession } from '../home/private-sign-in';
import type { SetupTarget } from '../lib/app-return';
import { Button, Card, ErrorNote, Section, Toolbar } from '../ui';

const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
const KEY: Record<string, string> = { passkey: 'your passkey', 'siwe-eoa': 'your wallet', google: 'your Google account', email: 'your email address' };

export function ReservedAppConsent({ session, target, cancel }: { session: ReservedSession; target: SetupTarget; cancel: () => void }) {
  const [review, setReview] = useState<AppReview>(), [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(''), [failure, setFailure] = useState('');
  const lock = useRef(false);
  const load = () => reviewApp(session, target.path).then(setReview)
    .catch(() => setFailure('Home could not prepare this. Try again, or sign in again.'));
  // Someone who already allowed this app goes straight back to it. Otherwise they are asked, once.
  useEffect(() => {
    let active = true;
    const t = setTimeout(() => {
      void load();
      continueApp(session, target.path).then(to => { if (active) window.location.replace(to); }, () => { if (active) setAsking(true); });
    }, 0);
    return () => { active = false; clearTimeout(t); };
  }, [session, target.path]); // eslint-disable-line react-hooks/exhaustive-deps
  async function allow() {
    if (lock.current || !review) return;
    lock.current = true;
    setFailure('');
    setBusy(session.method === 'passkey' || session.method === 'siwe-eoa' ? 'Confirm on your device…' : 'Opening ' + target.label + '…');
    try {
      window.location.replace(await allowApp(session, target.path, review));
      return;
    } catch {
      // The review was spent. A new one is read before another try.
      setReview(undefined);
      setFailure('Access was not confirmed. Nothing was shared. You can try again.');
      void load();
    }
    setBusy('');
    lock.current = false;
  }
  if (!asking) return <p role="status">Opening {target.label}…</p>;
  return <Section title={'Continue to ' + target.label}>
    <Card>
      <p>Let <strong>{target.label}</strong> save what you do in the app at your Home? It can’t see anything else.</p>
      <Toolbar>
        <Button variant="primary" disabled={!review || !!busy} onClick={() => void allow()}>Allow and continue</Button>
        <Button disabled={!!busy} onClick={cancel}>Not now</Button>
      </Toolbar>
      {busy && <p role="status">{busy}</p>}
      {failure && <ErrorNote>{failure}</ErrorNote>}
    </Card>
  </Section>;
}

export function ReservedApps({ session }: { session: ReservedSession }) {
  const [apps, setApps] = useState<Awaited<ReturnType<typeof allowedApps>>>();
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState('');
  useEffect(() => {
    let active = true;
    allowedApps(session.agent).then(a => { if (active) setApps(a); })
      .catch(() => { if (active) setFailure('Home couldn’t load your apps. Reload to try again.'); });
    return () => { active = false; };
  }, [session.agent]);
  async function stop(id: string) {
    if (busy) return;
    setBusy(true); setFailure('');
    try { await withdrawApp(session.agent, id); setApps(a => a?.filter(x => x.client_id !== id)); }
    catch { setFailure('Home could not confirm that access was stopped. Try again.'); }
    setBusy(false);
  }
  return <Section title="Apps">
    <Card>
      {!apps && !failure && <p role="status">Loading…</p>}
      {apps?.length === 0 && <p>No app keeps records for you here.</p>}
      {apps?.map(a => <div key={a.client_id}>
        <p><strong>{a.name ?? a.client_id}</strong><br />Keeps what you save in it, in its own folder. Until {day(a.expires)}.</p>
        <Toolbar><Button disabled={busy} onClick={() => void stop(a.client_id)}>Stop access for {a.name ?? a.client_id}</Button></Toolbar>
      </div>)}
      {!!apps?.length && <p>Stopping access takes effect at the app’s next request. What it saved stays at your Home.</p>}
      {!!apps?.length && <p>Keep {KEY[session.method] ?? 'your sign-in'} safe. Until you set up a full account, it is the only way back to what these apps saved.</p>}
      {failure && <ErrorNote>{failure}</ErrorNote>}
    </Card>
  </Section>;
}
