'use client';
// Kept outside the ordinary portal and its SessionProvider. Only the private
// HttpOnly cookie can authenticate subsequent actions.
import { useEffect, useRef, useState } from 'react';
import {
  closePrivateSession, resumePrivateSession, privatePasskeyLogin, privateSiweLogin, sendPrivateCode,
  verifyPrivateCode, type ReservedSession,
} from '../home/private-sign-in';
import { verificationElapsed } from '../lib/private-sign-in';
import { loadPasskey } from '../lib/passkey';
import { Button, Card, ErrorNote, KeyValue, Section, Toolbar } from '../ui';
import { FullHomeSetup } from './FullHomeSetup';
import { PrivateAgentActions } from './PrivateAgentActions';

export function PrivateAgentSignIn() {
  const lock = useRef(false);
  const [session, setSession] = useState<ReservedSession>();
  const [email, setEmail] = useState(''), [code, setCode] = useState('');
  const [sent, setSent] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [hasKey, setHasKey] = useState<boolean>();
  const inspect = () => { try { setHasKey(!!loadPasskey()); } catch { setHasKey(undefined); } };
  const [setup, setSetup] = useState(false);
  const [restoring, setRestoring] = useState(true);
  useEffect(() => {
    let active = true;
    inspect();
    void resumePrivateSession().then(current => {
      if (active) setSession({ ...current, elapsedMs: verificationElapsed() });
    }).catch(() => undefined).finally(() => { if (active) setRestoring(false); });
    return () => { active = false; };
  }, []);
  function run(work: () => Promise<void | ReservedSession>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true); setError('');
    void work().then(result => {
      if (result) {
        setEmail(''); setCode(''); setSent(false);
        setSession(result);
      }
    }).catch(() => {
      setCode('');
      setError(session ? 'Could not confirm sign-out. Try again or close this browser session.' :
        'Private sign-in could not be confirmed. Check your method and try again.');
    }).finally(() => { inspect(); setBusy(false); lock.current = false; });
  }
  if (restoring) return <p role="status">Checking for a private session…</p>;
  return <>
    <p>Use your agent before its account is deployed. Signing in here sends no network transaction and incurs no deployment fee.</p>
    {session ? <>
      <Section title="Reserved account">
        {session.elapsedMs !== undefined && <p role="status">
          Verified and opened in {(session.elapsedMs / 1000).toFixed(2)} seconds.
        </p>}
        <KeyValue rows={[['Agent', session.agent], ['Sign-in', session.method === 'siwe-eoa' ? 'SIWE' : session.method === 'google' ? 'Google' : session.method]]} />
        <p>Open Home to manage your profile, notes, tasks, contacts and credentials. Your account can stay undeployed.</p>
        {!setup && <Toolbar>
          <a className="ui-btn ui-btn--primary" href="/">Open Home</a>
          <Button disabled={busy || session.method === 'google'} onClick={() => setSetup(true)}>Review deployment</Button>
          <Button disabled={busy} onClick={() => run(async () => {
            await closePrivateSession(session.agent);
            setSession(undefined);
          })}>Sign out of private agent</Button>
        </Toolbar>}
      </Section>
      {setup ? <FullHomeSetup session={session} cancel={()=>setSetup(false)} /> : !busy && <PrivateAgentActions agent={session.agent} method={session.method} verifiedInitialGrants={session.grants} />}
    </> : <>
      <Section title="Use your email">
        <Card>
          <form onSubmit={e => {
            e.preventDefault();
            if (sent) run(() => verifyPrivateCode(email, code));
            else run(async () => { await sendPrivateCode(email); setSent(true); });
          }}>
            <label>Email address
              <input className="ui-input" type="email" required autoComplete="email" disabled={busy || sent}
                value={email} onChange={e => setEmail(e.target.value)} />
            </label>
            {sent && <label>Six-digit code
              <input className="ui-input" type="text" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6}
                autoComplete="one-time-code" disabled={busy} value={code} onChange={e => setCode(e.target.value)} />
            </label>}
            <Toolbar>
              <Button type="submit" variant="primary" disabled={busy}>{sent ? 'Verify and sign in' : 'Send code'}</Button>
              {sent && <Button type="button" disabled={busy} onClick={() => {
                setCode(''); setSent(false); setError('');
              }}>Start over</Button>}
            </Toolbar>
          </form>
        </Card>
      </Section>
      <Section title="Use another method">
        <p>Choose the same method each time. A new passkey creates a separate identity. It cannot recover or change an existing agent.</p>
        <Toolbar>
          {hasKey !== undefined && <Button disabled={busy} onClick={() => run(() => privatePasskeyLogin(!hasKey))}>
            {hasKey ? 'Use this device’s passkey' : 'Create a new passkey'}
          </Button>}
          <Button disabled={busy} onClick={() => run(privateSiweLogin)}>Sign in with Ethereum (SIWE)</Button>
        </Toolbar>
      </Section>
    </>}
    {busy && <p role="status">Checking…</p>}
    {error && <ErrorNote>{error}</ErrorNote>}
  </>;
}
