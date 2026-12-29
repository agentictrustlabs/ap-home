'use client';
import { useEffect, useRef, useState } from 'react';
import { sendPrivateCode, type ReservedSession } from '../home/private-sign-in';
import { forgetAppRequest, googleSetupPath, type SetupTarget } from '../lib/app-return';
import { DEPLOYMENT_EPOCH } from '../lib/chain';
import { Button, Card, ErrorNote, Section, Toolbar } from '../ui';

type Props = { session: ReservedSession; cancel: () => void; target?: SetupTarget; returning?: boolean };
const uncertain = 'Home could not confirm setup. Open Home to check your account before trying again.';

export function FullHomeSetup({ session, cancel, target, returning }: Props) {
  const [consent, setConsent] = useState(false), [sent, setSent] = useState(false);
  const [email, setEmail] = useState(''), [code, setCode] = useState('');
  const [busy, setBusy] = useState(''), [failure, setFailure] = useState('');
  const lock = useRef(false);
  const mail = session.method === 'email', google = session.method === 'google';
  const canSubmit = !!target || consent;
  // Only an explicitly approved Google setup can continue here. The marker
  // restores this screen. The server consumes the actual one-use proof.
  useEffect(() => {
    if (!returning || !google || lock.current) return;
    if (googleSetupPath(session, DEPLOYMENT_EPOCH) !== (target?.path ?? '/')) { setFailure(uncertain); return; }
    forgetAppRequest();
    lock.current = true;
    setBusy('Checking your sign-in…');
    void import('../home/full-home').then(m => m.setUpFullHome(session, '', '', setBusy, target))
      .catch(() => setFailure(uncertain)).finally(() => { setBusy(''); lock.current = false; });
  }, [returning, google, session, target]);

  async function submit() {
    if (lock.current || !canSubmit || returning) return;
    lock.current = true;
    setFailure('');
    try {
      if (session.expires && session.expires * 1000 <= Date.now()) throw Error('Session expired');
      if (mail && !sent) {
        setBusy('Sending a fresh code…');
        await sendPrivateCode(email, session.agent);
        setSent(true);
        return;
      }
      setBusy('Checking your sign-in…');
      const { setUpFullHome, confirmWithGoogle } = await import('../home/full-home');
      if (google) return await confirmWithGoogle(session, target);
      await setUpFullHome(session, email, code, setBusy, target);
    } catch {
      setCode('');
      setFailure(mail && !sent ? 'Could not send a code. Check your sign-in and try again.' : uncertain);
    } finally { setBusy(''); lock.current = false; }
  }

  const heading = target?.app ? 'Continue to ' + target.label : target?.label ?? 'Activate full Home';
  return <Section title={heading}>
    <Card>
      {target?.app && <p>Home will reopen the sign-in request from {target.label}. The app still needs your permission.</p>}
      {target && !target.app && <p>Home will open this feature for you to review. You decide what to change.</p>}
      <p>Activating keeps your agent address and permanently creates your account on the public network.
        Network fees may apply. Your estate connection may become discoverable.</p>
      <p>Home will prepare your vault and request eligible estate credentials.</p>
      {!returning && <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        {mail ? <>
          {!sent && <label>Same email address
            <input className="ui-input" type="email" autoComplete="email" required disabled={!!busy}
              value={email} onChange={e => setEmail(e.target.value)} />
          </label>}
          {sent && <label>New six-digit code
            <input className="ui-input" type="text" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code"
              required disabled={!!busy} value={code} onChange={e => setCode(e.target.value)} />
          </label>}
        </> : <p>{google ? 'Choose the same Google account to confirm activation and continue here.' :
          'Use your original sign-in method. Your device will ask you to approve activation and sign in.'}</p>}
        {!target && <label><input type="checkbox" required checked={consent} disabled={!!busy} onChange={e => setConsent(e.target.checked)} />
          {' '}I approve activating full Home for this agent.</label>}
        <Toolbar>
          <Button variant="primary" type="submit" disabled={!canSubmit || !!busy}>
            {mail && !sent ? 'Send setup code' : google ? 'Activate with Google' : 'Activate and continue'}
          </Button>
          <Button type="button" disabled={!!busy} onClick={cancel}>{target ? 'Not now' : 'Keep using private agent'}</Button>
        </Toolbar>
      </form>}
      {busy && <p role="status">{busy}</p>}
      {failure && <ErrorNote>{failure} <a href="/">Open Home</a></ErrorNote>}
    </Card>
  </Section>;
}
