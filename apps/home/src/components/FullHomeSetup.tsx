'use client';
import { useRef, useState } from 'react';
import { sendPrivateCode, type ReservedSession } from '../home/private-sign-in';
import { Button, Card, ErrorNote, Section, Toolbar } from '../ui';

/** `app`: the app whose request waits for this account (lib/app-return.ts). */
export function FullHomeSetup({ session, cancel, app }: { session: ReservedSession; cancel:()=>void; app?: string }) {
  const [consent, setConsent] = useState(false), [sent, setSent] = useState(false);
  const [email, setEmail] = useState(''), [code, setCode] = useState('');
  const [busy, setBusy] = useState(''), [failure, setFailure] = useState('');
  const lock = useRef(false);
  const mail = session.method === 'email';
  async function submit() {
    if (lock.current || !consent) return;
    lock.current = true;
    setFailure('');
    try {
      if (mail && !sent) {
        setBusy('Sending a fresh code…');
        await sendPrivateCode(email, session.agent);
        setSent(true);
        return;
      }
      setBusy('Checking your sign-in again…');
      const {setUpFullHome} = await import('../home/full-home');
      await setUpFullHome(session,email,code,setBusy);
    } catch {
      setCode('');
      setFailure(mail && !sent ? 'Could not send the setup code. Check your private session and try again.' :
        'Setup could not be confirmed. Check your sign-in details. If deployment started, sign in from Home to check its status before trying again.');
    } finally { setBusy(''); lock.current=false; }
  }
  return <Section title={app ? `Set up your account for ${app}` : 'Set up full Home'}>
    <Card>
      {app && <p>{app} asks for a permission that is recorded on the network, so your agent needs its account there. After this, Home returns you to {app}.</p>}
      <p>Keep your agent address and deploy its account on the public network. This can submit transactions and incur fees. Deployment is permanent.</p>
      <p>Home will prepare your vault and request eligible estate credentials. Your estate connection may become discoverable. You can choose a name later.</p>
      <p>{mail ? 'Use the same email and a fresh code. Submitting the code approves deployment.' :
        'Verify with the same sign-in method, approve the deployment signature, then sign in again.'}</p>
      <form onSubmit={e=>{e.preventDefault(); void submit();}}>
        {mail && <label>Same email address
          <input className="ui-input" type="email" autoComplete="email" required disabled={sent || !!busy}
            value={email} onChange={e=>setEmail(e.target.value)} />
        </label>}
        {sent && <label>New six-digit code
          <input className="ui-input" type="text" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code"
            required disabled={!!busy} value={code} onChange={e=>setCode(e.target.value)} />
        </label>}
        <label><input type="checkbox" required checked={consent} disabled={!!busy} onChange={e=>setConsent(e.target.checked)} />
          {' '}I approve deploying this agent and setting up full Home.</label>
        <Toolbar>
          <Button variant="primary" type="submit" disabled={!consent || !!busy}>
            {mail && !sent ? 'Send setup code' : 'Verify and deploy'}
          </Button>
          <Button type="button" disabled={!!busy} onClick={cancel}>{app ? 'Not now' : 'Keep using private agent'}</Button>
        </Toolbar>
      </form>
      {busy && <p role="status">{busy}</p>}
      {failure && <ErrorNote>{failure} <a href="/">Open Home</a></ErrorNote>}
    </Card>
  </Section>;
}
