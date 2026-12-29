'use client';
// The person's three credentials on an estate that issues its own (Ring 0 spec 465 §5, D11, D12): Estate Member and
// Email Verified from the estate, Name Registered from AP Commons naming. One list, three cards, in that order. Each
// card says what the credential says, who issued it, when it expires and its state.
//
// The estate's two come from ONE request the Home makes without the person doing anything (estate-credentials-client).
// A credential is shown as issued only when the runtime holds it and verified it in that read. "Being issued…" is
// honest: the estate has signed it and is publishing its record, and this list asks again, gently, until it arrives.
//
// The federation's independent email check stays reachable on the Email Verified card, closed until asked for.
// The Commons station is never asked for Estate Member here.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { BusyButton } from '../shared/BusyButton';
import { StatusBadge } from '../../ui';
import type { EstateCredentialsRead } from '../../home/estate-credentials-client';
import { exportCredential } from '../../home/estate-membership-client';
import {
  CREDENTIAL_CARD_TEST_IDS, estateEmailCard, estateMemberCard, estateNameCard, federationEmailCard, independentEmailLine, nameRegisteredCard,
  type CredentialCard,
} from '../../lib/credential-cards';
import type { FederationParts } from './FederatedCredentials';
import { btnPrimarySty, btnSty, errorText, inputSty, mutedText } from './theme';

/** How long to wait before each further check while a credential is being issued. The last one repeats. */
export const PENDING_CHECK_DELAYS_MS: readonly number[] = [1_500, 2_500, 4_000, 10_000];   // spec 466 L8: a pending credential is usually seconds from delivery
/** Checks made by the page itself before it leaves the rest to the "Check now" button. */
const PENDING_CHECKS_MAX = 40;

type Ready = Extract<EstateCredentialsRead, { kind: 'ready' | 'blocked' }>;

function Card({ card, busy, children }: { card: CredentialCard; busy?: boolean; children?: ReactNode }) {
  const title = useId();
  return (
    <li style={{ listStyle: 'none' }}>
      <article className="ui-card" aria-labelledby={title} aria-busy={busy || card.state === 'pending' || card.state === 'publishing' || card.state === 'checking'}
        data-testid={CREDENTIAL_CARD_TEST_IDS[card.key]} data-state={card.state} style={{ overflowWrap: 'anywhere' }}>
        <div className="ui-card-head">
          <h3 id={title} className="ui-card-title" style={{ margin: 0 }}>{card.title}</h3>
          <span role="status" data-testid={CREDENTIAL_CARD_TEST_IDS[card.key] + '-state'}>
            <StatusBadge label={card.stateLabel} tone={card.tone} live={card.state === 'pending' || card.state === 'publishing'} />
          </span>
        </div>
        <p style={{ margin: '0 0 var(--sp-2)' }}>{card.says}</p>
        {(card.issuedBy || card.expires) && <p className="ui-meta" style={{ margin: 0 }}>
          {card.issuedBy && <span data-testid={CREDENTIAL_CARD_TEST_IDS[card.key] + '-issuer'}>{card.issuedBy}</span>}
          {card.issuedBy && card.expires && ' · '}
          {card.expires && <span data-testid={CREDENTIAL_CARD_TEST_IDS[card.key] + '-expires'}>{card.expires}</span>}
        </p>}
        {card.lines.map((line) => <p key={line} className="ui-meta" style={{ margin: 'var(--sp-1) 0 0' }}>{line}</p>)}
        {children}
      </article>
    </li>
  );
}
const actions = { display: 'flex', flexWrap: 'wrap', gap: '.5rem', alignItems: 'center', marginTop: 'var(--sp-3)' } as const;

/** The estate's own code for a person who is already signed in: one address, one six-digit code, then the request. */
export function VerifyMyEmail({ token, suggested, onVerified }: { token: string; suggested: string; onVerified: () => Promise<boolean> }) {
  const [step, setStep] = useState<'closed' | 'address' | 'code' | 'verified'>('closed');
  const [email, setEmail] = useState(suggested);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'send' | 'check' | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => { setEmail((typed) => typed || suggested); }, [suggested]);
  const post = async (path: string, body: unknown): Promise<{ ok: boolean; data: { error?: string; status?: string } }> => {
    const r = await fetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: r.ok, data: await r.json().catch(() => ({})) as { error?: string; status?: string } };
  };
  const send = async () => {
    if (busy) return;
    setBusy('send'); setProblem(''); setCode('');
    try {
      const r = await post('/connect/email/start', { email: email.trim().toLowerCase() });
      if (r.ok) setStep('code');
      else setProblem(r.data.error ? `The code was not sent: ${r.data.error}.` : 'The code was not sent. Try again in a moment.');
    } catch { setProblem('The code was not sent. Try again in a moment.'); } finally { setBusy(null); }
  };
  const check = async () => {
    if (busy) return;
    setBusy('check'); setProblem('');
    try {
      const r = await post('/connect/email/verify', { email: email.trim().toLowerCase(), otp: code.trim() });
      if (!r.ok || r.data.status !== 'linked') {
        setProblem(r.data.error ? `That did not work: ${r.data.error}.` : 'That did not work. Check the code and try again.');
        return;
      }
      setStep('verified');
      // The code is confirmed. The same one request now carries its receipt.
      if (!await onVerified()) setProblem('Your email is verified, but the credential was not issued just now. Choose Check again in a moment.');
    } catch { setProblem('That did not work. Check the code and try again.'); } finally { setBusy(null); }
  };
  if (step === 'closed') return (
    <div style={actions}>
      <button type="button" style={btnPrimarySty} onClick={() => setStep('address')}>Verify my email</button>
    </div>
  );
  return (
    <div style={{ marginTop: 'var(--sp-3)' }}>
      {step === 'address' && <form onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label>Your email address{' '}
          <input type="email" required maxLength={254} autoComplete="email" disabled={busy !== null} style={inputSty}
            value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <div style={actions}>
          <BusyButton busy={busy === 'send'} busyLabel="Sending…" style={btnPrimarySty} disabled={!email.trim()} onClick={() => void send()}>Send me a code</BusyButton>
          <button type="button" style={btnSty} disabled={busy !== null} onClick={() => { setStep('closed'); setProblem(''); }}>Cancel</button>
        </div>
        <p style={{ ...mutedText, margin: 'var(--sp-2) 0 0' }}>We send a six-digit code to this address. Verifying it also lets you sign in with this address.</p>
      </form>}
      {step === 'code' && <form onSubmit={(e) => { e.preventDefault(); void check(); }}>
        <p role="status" style={{ margin: '0 0 var(--sp-2)' }}>We sent a six-digit code to {email.trim().toLowerCase()}. It works for five minutes.</p>
        <label>Six-digit code{' '}
          <input required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" disabled={busy !== null}
            style={{ ...inputSty, letterSpacing: '.1em' }} value={code} onChange={(e) => setCode(e.target.value)} /></label>
        <div style={actions}>
          <BusyButton busy={busy === 'check'} busyLabel="Checking…" style={btnPrimarySty} disabled={!/^\d{6}$/.test(code.trim())} onClick={() => void check()}>Verify</BusyButton>
          <BusyButton busy={busy === 'send'} busyLabel="Sending…" style={btnSty} disabled={busy !== null} onClick={() => void send()}>Send another code</BusyButton>
          <button type="button" style={btnSty} disabled={busy !== null} onClick={() => { setStep('address'); setProblem(''); }}>Change address</button>
        </div>
      </form>}
      {problem && <p role="alert" style={{ ...errorText, margin: 'var(--sp-2) 0 0' }}>{problem}</p>}
    </div>
  );
}

const EMAIL_FROM_COMMONS = { commons: 'EmailVerified' } as const;
const NAME_FROM_COMMONS = { commons: 'NameRegistered' } as const;
/** The signed credential as a file. The agent checks it again first, so a suspended or revoked one is not handed out. */
export function Download({ read, file }: { read(): Promise<{ credential: string; mediaType: string } | null>; file: string }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const download = async () => {
    if (busy) return;
    setBusy(true); setProblem('');
    try {
      const out = await read();
      if (!out) { setProblem('The credential could not be checked just now, so it was not downloaded.'); return; }
      const url = URL.createObjectURL(new Blob([out.credential], { type: out.mediaType }));
      Object.assign(document.createElement('a'), { href: url, download: file }).click();
      URL.revokeObjectURL(url);
    } catch { setProblem('The credential could not be downloaded.'); } finally { setBusy(false); }
  };
  return <>
    <div style={actions}><BusyButton busy={busy} busyLabel="Checking…" style={btnSty} onClick={() => void download()}>Download credential</BusyButton></div>
    {problem && <p role="alert" style={{ ...errorText, margin: 'var(--sp-2) 0 0' }}>{problem}</p>}
  </>;
}

export function CredentialCards({ read, parts, token, estate, agentName, claimedName, signInEmail, refresh, pendingCheckDelaysMs = PENDING_CHECK_DELAYS_MS }: {
  read: Ready;
  /** The federation ceremony's parts: the independent email check and the name step. */
  parts: FederationParts;
  token: string;
  /** The estate's name, as the person knows it. */
  estate: string;
  agentName?: string | undefined;
  claimedName?: string | undefined;
  signInEmail?: string | undefined;
  /** Makes the one request again (`connect`), and answers with what it found. */
  refresh: () => Promise<EstateCredentialsRead | null>;
  pendingCheckDelaysMs?: readonly number[];
}) {
  const ready = read.kind === 'ready' ? read : null;
  const block = read.kind === 'blocked' ? read.reason : null;
  const [asking, setAsking] = useState(false);
  const [independent, setIndependent] = useState(false);
  const independentRegion = useId();

  const ask = async () => {
    if (asking) return null;
    setAsking(true);
    try { return await refresh(); } finally { setAsking(false); }
  };

  // BEING ISSUED: ask again by itself, less and less often, and never from a hidden tab. Asking is the same idempotent
  // request; a credential appears here only once the runtime has verified and saved it.
  const waiting = !!ready && [ready.member, ready.email, ready.name].some((v) => !!v && v.pending === true && !v.held);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (!waiting) return;
    let stopped = false, checks = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const plan = () => {
      if (stopped || timer !== undefined || checks >= PENDING_CHECKS_MAX || hidden()) return;
      const delay = pendingCheckDelaysMs[Math.min(checks, pendingCheckDelaysMs.length - 1)] ?? 60_000;
      timer = setTimeout(() => {
        timer = undefined;
        if (stopped || hidden()) return;
        checks++;
        void refreshRef.current().catch(() => null).then(plan);
      }, delay);
    };
    const onVisible = () => { if (!hidden()) plan(); };
    document.addEventListener('visibilitychange', onVisible);
    plan();
    return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [waiting, pendingCheckDelaysMs]);

  const member = estateMemberCard(ready?.member ?? null, estate, block, ready?.issuanceUnavailable);
  // The estate issues Email Verified itself, or (an estate that does not) the federation's check is the only one.
  const ownEmail = !!block || !!ready?.emailOffered;
  const loading = !parts.view && parts.busy && !parts.notice;
  const email = ownEmail ? estateEmailCard(ready?.email ?? null, estate, block, ready?.issuanceUnavailable) : federationEmailCard(parts.view, loading);
  // Where the estate attests its own registry's names, that is the one Name Registered; AP Commons is not asked.
  const ownName = !!ready?.name;
  const name = ready?.name ? estateNameCard(ready.name, estate, claimedName ?? agentName) : nameRegisteredCard(parts.view, { name: agentName, claimedName, working: parts.working, available: parts.available, loading });
  const second = ownEmail ? independentEmailLine(parts.view) : null;
  const checkAgain = (label = 'Check again') =>
    <BusyButton busy={asking} busyLabel="Checking…" style={btnSty} onClick={() => void ask()}>{label}</BusyButton>;
  const federationReachable = parts.available && !parts.notice && !!parts.view;

  return (
    <section aria-label="Your credentials" data-testid="credential-list" style={{ marginBottom: 'var(--sp-5)' }}>
      <ol style={{ margin: 0, padding: 0 }}>
        <Card card={member} busy={asking}>
          {member.state === 'issued' && <Download read={() => exportCredential(token, 'member')} file="estate-membership.vc.jwt" />}
          {(member.state === 'pending' || member.state === 'publishing') && <div style={actions}>{checkAgain('Check now')}</div>}
          {(member.state === 'needs-action' || member.state === 'unknown') && <div style={actions}>{checkAgain()}</div>}
        </Card>

        <Card card={email} busy={asking}>
          {email.state === 'issued' && <Download read={() => exportCredential(token, ownEmail ? 'email' : EMAIL_FROM_COMMONS)} file="email-verified.vc.jwt" />}
          {ownEmail && email.state === 'needs-action' &&
            <VerifyMyEmail token={token} suggested={signInEmail ?? ''} onVerified={async () => {
              const next = await ask();
              return next?.kind === 'ready' && (!!next.email?.held || next.email?.pending === true);
            }} />}
          {ownEmail && (email.state === 'pending' || email.state === 'publishing') && <div style={actions}>{checkAgain('Check now')}</div>}
          {ownEmail && email.state === 'unknown' && <div style={actions}>{checkAgain()}</div>}
          {second && <p className="ui-meta" data-testid="credential-email-verified-independent" style={{ margin: 'var(--sp-2) 0 0' }}>{second}</p>}
          {ownEmail && federationReachable && <div style={{ marginTop: 'var(--sp-3)' }}>
            <button type="button" style={btnSty} aria-expanded={independent} aria-controls={independentRegion}
              onClick={() => setIndependent((open) => !open)}>Get an independent check from the federation</button>
            <div id={independentRegion} role="region" aria-label="Independent check from the federation" hidden={!independent}
              style={{ marginTop: 'var(--sp-3)', display: independent ? 'grid' : 'none', gap: '1rem' }}>
              <p className="ui-meta" style={{ margin: 0 }}>
                Some services ask for an email check made by someone other than {estate}. The federation sends its own code to your address and issues a second credential.
              </p>
              {independent && parts.email}
            </div>
          </div>}
          {!ownEmail && !parts.notice && <div style={{ marginTop: 'var(--sp-3)', display: 'grid', gap: '1rem' }}>{parts.email}</div>}
        </Card>

        <Card card={name} busy={ownName ? asking : parts.busy}>
          {name.state === 'issued' && <Download read={() => exportCredential(token, ownName ? 'name' : NAME_FROM_COMMONS)} file="name-registered.vc.jwt" />}
          {ownName
            ? name.state !== 'issued' && <div style={actions}>
                {claimedName ?? agentName ? checkAgain(name.state === 'pending' || name.state === 'publishing' ? 'Check now' : undefined) : <a href="/naming" style={btnSty}>Choose a name</a>}
              </div>
            : parts.notice
            ? <div style={{ marginTop: 'var(--sp-3)' }}>{parts.notice}</div>
            : <div style={{ marginTop: 'var(--sp-3)', display: 'grid', gap: '1rem' }}>
                {parts.status}
                {parts.name}
                {parts.view && <div>{parts.refresh}</div>}
              </div>}
        </Card>
      </ol>
    </section>
  );
}
