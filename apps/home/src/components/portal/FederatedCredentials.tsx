'use client';
import { useEffect, useState } from 'react';
import type { BadgeType, Display, JourneyAction, JourneyView } from '@ap-home/shared/federated-home';
import { ensureCsrfToken } from '../../csrf';
import { aprim } from '../../lib/estate-services';
import { btnPrimarySty, btnSty, errorText, inputSty, mutedText } from './theme';

const labels: Record<Display, string> = {
  valid: 'Verified now', suspended: 'Suspended', revoked: 'Revoked', unknown: 'Could not verify',
  none: 'No offer', declined: 'Declined', offered: 'Ready to review',
};

// Only the display projection comes back. No browser or telemetry persistence,
// query strings, general agent messages, sign-in flow, or automatic purchase.
async function request(token: string, action: JourneyAction): Promise<JourneyView | null> {
  const csrf = await ensureCsrfToken();
  const response = await fetch('/a2a/session/federated-credentials', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(action),
  });
  if (response.status === 404 && action.action === 'status') return null;
  if (!response.ok) throw new Error('credential_action_failed');
  return response.json() as Promise<JourneyView>;
}

export function FederatedCredentials({ token }: { token: string }) {
  const [view, setView] = useState<JourneyView | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);
  const [email, setEmail] = useState('');
  const [changingEmail, setChangingEmail] = useState(false);
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  useEffect(() => {
    let live = true;
    void request(token, { action: 'status' }).then(v => { if (live) setView(v); })
      .catch(() => { if (live) setProblem(true); });
    return () => { live = false; };
  }, [token]);
  const run = async (action: JourneyAction) => {
    if (busy) return;
    setBusy(true);
    setProblem(false);
    setCode('');
    setEmail('');
    try {
      setView(await request(token, action));
      if (action.action === 'send') setChangingEmail(false);
    }
    catch {
      setProblem(true);
      // The request may have completed despite a lost response. Never retry
      // the mutation. A new read can only offer the next safe step.
      setView(await request(token, { action: 'status' }).catch(() => null));
    } finally { setBusy(false); }
  };
  const changeMailbox = (change: boolean) => {
    setCode('');
    setEmail('');
    setProblem(false);
    setChangingEmail(change);
  };
  if (!view && !problem) return null;
  const purchase = view?.purchase;
  const quote = purchase?.quote;
  const action = (title: string, a: JourneyAction, primary = false) => (
    <button type="button" disabled={busy} style={primary ? btnPrimarySty : btnSty} onClick={() => void run(a)}>{title}</button>
  );
  const badge = (type: BadgeType, title: string, status: Display) => (
    <div>
      <strong>{title}</strong> · {labels[status]}
      {type === 'NameRegistered' && status === 'valid' && quote && <div>{quote.name}</div>}
      {status === 'offered' && <p>
        {type === 'EmailVerified'
          ? 'The federation confirms mailbox access. The credential omits your address.'
          : 'AP Commons confirms your agent owns ' + quote?.name + '.'}{' '}
        {action('Verify and save in my vault', { action: 'accept', type }, true)}{' '}
        {action('Decline', { action: 'decline', type })}
      </p>}
    </div>
  );
  return (
    <section className="manage-card" aria-label="Federation credentials" aria-busy={busy}
      style={{ display: 'grid', gap: '1rem', marginBottom: '1rem', overflowWrap: 'anywhere' }}>
      <div className="manage-card-head">
        <span className="manage-card-label">Federation credentials</span>
        {action('Refresh', { action: 'status' })}
      </div>
      {problem && <div role="alert" style={errorText}>
        We couldn’t confirm the last step. Refresh your vault or resume the existing request.
      </div>}
      {view && <>
        {badge('EmailVerified', 'Email Verified', view.email)}
        {(view.connection === 'none' || (view.connection === 'code' && changingEmail)) && <form onSubmit={e => {
          e.preventDefault();
          void run({ action: 'send', email: email.trim() });
        }}>
          <label>Email to verify{' '}<input type="email" autoComplete="off" disabled={busy} style={inputSty} required maxLength={254}
            value={email} onChange={e => setEmail(e.target.value)} /></label>{' '}
          <button type="submit" disabled={busy} style={btnPrimarySty}>Send one code</button>{' '}
          {changingEmail && <button type="button" style={btnSty} disabled={busy} onClick={() => changeMailbox(false)}>Back to code</button>}
          <p style={mutedText}>The federation sends a code to this mailbox. You decide separately whether to connect it to this Home.</p>
        </form>}
        {view.connection === 'code' && !changingEmail && <form onSubmit={e => { e.preventDefault(); void run({ action: 'confirm', code }); }}>
          <label>Eight-digit code{' '}<input required style={inputSty} autoComplete="one-time-code"
            disabled={busy} inputMode="numeric" pattern="[0-9]{8}" maxLength={8} value={code} onChange={e => setCode(e.target.value)} /></label>{' '}
          <button type="submit" disabled={busy} style={btnPrimarySty}>Verify email</button>{' '}
          {action('Send another code', { action: 'resend' })}{' '}
          {action('Resume verification', { action: 'resume' })}{' '}
          <button type="button" style={btnSty} disabled={busy} onClick={() => changeMailbox(true)}>Change email</button>
        </form>}
        {view.connection === 'verified' && <div>
          <span>{view.connected ? 'Email connected to this Home.' : 'Your mailbox is separate from this Home.'}</span>{' '}
          {view.connected ? action('Disconnect', { action: 'disconnect' }) : action('Connect email', { action: 'connect' })}
          <div style={mutedText}>Connecting this mailbox leaves your sign-in methods unchanged.</div>
        </div>}
        {badge('NameRegistered', 'Name Registered', view.name)}
        {view.protectedNaming && view.email === 'valid' && (!purchase || purchase.state === 'quoted') &&
          <form onSubmit={e => { e.preventDefault(); void run({ action: 'quote', name: label.toLowerCase() + '.me' }); }}>
            <label>Public name{' '}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.25rem', maxWidth: '100%' }}>
                <input required style={{ ...inputSty, minWidth: 0, width: '11rem' }} maxLength={63} pattern="[a-zA-Z0-9][a-zA-Z0-9\-]*"
                  value={label} onChange={e => setLabel(e.target.value)} />
                <span>.me</span>
              </span>
            </label>{' '}
            <button type="submit" disabled={busy} style={btnSty}>Check sponsorship</button>
          </form>}
        {purchase?.state === 'quoted' && quote && view.email === 'valid' && <div>
          <strong>{quote.name} · {aprim(BigInt(quote.price))} APrim</strong>
          <p>Share only proof of mailbox access with {quote.audience} for this registration. The sponsor may keep no copy.</p>
          <p>Paid by {quote.payer} for {quote.beneficiary}. Quote expires {new Date(quote.expiresAt).toLocaleString()}.</p>
          {action('Share proof and register ' + quote.name, { action: 'purchase', operationId: quote.operationId, consent: true }, true)}
        </div>}
        {(purchase?.state === 'pending' || (purchase?.state === 'settled' && view.name === 'none')) && <div>
          Checking registration of {quote?.name}. {action('Resume without paying again', { action: 'reconcile' })}
        </div>}
        {purchase?.state === 'disputed' && <div role="alert">Your registration needs review. Keep the operation reference {quote?.operationId}.</div>}
      </>}
    </section>
  );
}
