'use client';
// Account-only Email Verified: its own item under the three cards, shown only when this Home offers it to this person.
// It says how it differs from the card above, because the two carry the same name for the same check.
import { useEffect, useId, useState } from 'react';
import type { AccountEmailView } from '@ap-home/shared/account-email';
import { exportAccountEmail, requestAccountEmail, type AccountEmailRead } from '../../home/account-email-client';
import { credentialDay } from '../../lib/credential-cards';
import { StatusBadge } from '../../ui';
import { BusyButton } from '../shared/BusyButton';
import { Download, VerifyMyEmail } from './CredentialCards';
import { btnSty } from './theme';

const WORDS = { valid: ['Issued', 'ok'], suspended: ['Suspended', 'warn'], revoked: ['Revoked', 'danger'], expired: ['Expired', 'warn'], unknown: ['Could not be checked', 'neutral'] } as const;
function state(view: AccountEmailView | null): { id: string; label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' | 'info' } {
  if (!view) return { id: 'unknown', label: 'Could not be checked', tone: 'neutral' };
  if (view.pending) return { id: 'pending', label: 'Being issued…', tone: 'info' };
  if (view.held) { const id = view.standing ?? 'unknown'; return { id, label: WORDS[id][0], tone: WORDS[id][1] }; }
  return { id: 'needs-action', label: 'Needs a code', tone: 'warn' };
}

export function AccountEmailCard({ token, estate, signInEmail }: { token: string; estate: string; signInEmail?: string | undefined }) {
  const [read, setRead] = useState<AccountEmailRead | null>(null);
  const [busy, setBusy] = useState(false);
  const title = useId();
  useEffect(() => {
    let left = false;
    setRead(null);
    void requestAccountEmail(token, 'status').then((r) => { if (!left) setRead(r); });
    return () => { left = true; };
  }, [token]);
  // Nothing at all until this Home is known to offer it: a person it is not for sees the page as it was.
  if (!read || read.kind === 'off') return null;
  const view = read.kind === 'ready' ? read.view : null, s = state(view);
  const ask = async (): Promise<AccountEmailRead> => {
    setBusy(true);
    try { const next = await requestAccountEmail(token, 'connect'); setRead(next); return next; } finally { setBusy(false); }
  };
  const again = !!view && !view.pending && (!view.held || view.standing === 'revoked' || view.standing === 'expired');
  const until = view?.held && view.standing === 'valid' ? credentialDay(view.validUntil) : null;
  return (
    <article className="ui-card" aria-labelledby={title} aria-busy={busy} data-testid="credential-account-email" data-state={s.id} style={{ overflowWrap: 'anywhere', marginBottom: 'var(--sp-5)' }}>
      <div className="ui-card-head">
        <h3 id={title} className="ui-card-title" style={{ margin: 0 }}>Email Verified, account-only</h3>
        <span role="status"><StatusBadge label={s.label} tone={s.tone} live={s.id === 'pending'} /></span>
      </div>
      <p style={{ margin: '0 0 var(--sp-2)' }}>You control an email address that {estate} checked with a code. This second form is signed by {estate}’s account, so anyone can check it from the chain without asking a website.</p>
      {view?.held && <p className="ui-meta" style={{ margin: 0 }}>Issued by {estate}{until ? ` · Expires ${until}` : ''}</p>}
      {view?.held && view.standing === 'valid' && <Download file="email-verified-account-only.vc.json" read={async () => {
        const out = await exportAccountEmail(token);
        return out && { credential: JSON.stringify(out, null, 2), mediaType: 'application/json' };
      }} />}
      {read.kind === 'blocked' && <p className="ui-meta" style={{ margin: 0 }}>{read.reason === 'renew-grant'
        ? 'It is kept in your vault. Allow Home to use your vault again to see it.' : 'This could not be read just now. Nothing is assumed from it until it can be.'}</p>}
      {again && <VerifyMyEmail token={token} suggested={signInEmail ?? ''} onVerified={async () => {
        const next = await ask();
        return next.kind === 'ready' && (next.view.pending === true || (next.view.held && next.view.standing === 'valid'));
      }} />}
      {(view?.pending || s.id === 'unknown') && <div style={{ marginTop: 'var(--sp-3)' }}>
        <BusyButton busy={busy} busyLabel="Checking…" style={btnSty} onClick={() => void ask()}>{view?.pending ? 'Check now' : 'Check again'}</BusyButton>
      </div>}
    </article>
  );
}
