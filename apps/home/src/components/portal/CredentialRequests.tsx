'use client';
// Another service asked this person's agent for credentials (Ring 0 spec 467). One card a request: who asks, by the
// address it proved, and what it would see. Nothing is shared until the person chooses Share.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { approveCredentialAsk, declineCredentialAsk, readCredentialAsks, shownCredentials, verifierHost, type CredentialAsk, type CredentialAsks } from '../../home/credential-requests';
import { resolveVia, signHashFor } from '../../home/onboarding';
import { Button, ErrorNote, Meta, Section } from '../../ui';

const EVERY_MS = 4_000;
const SAID = {
  presented: (h: string) => `Shared with ${h}.`,
  not_accepted: (h: string) => `${h} did not accept the answer. You can ask it to send a new request.`,
  gone: () => 'This request has expired. Nothing was shared.',
  failed: () => 'This could not be completed, and nothing was shared. Try again.',
  declined: (h: string) => `You said no. ${h} was told only that the request was declined.`,
} as const;

export function CredentialRequests() {
  const { session, agentAddress, agentDeployed, profile } = useSession();
  const token = session && agentAddress && agentDeployed ? session.token : null;
  const [asks, setAsks] = useState<CredentialAsks | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const working = useRef(false);
  const read = useCallback(async () => (token ? readCredentialAsks(token).catch(() => null) : null), [token]);
  useEffect(() => {
    setAsks(null); setSaid(null);
    if (!token) return;
    let on = true, timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === 'visible' && !working.current) {
        const got = await read();
        if (!on || got === 'off') return;
        if (got && !working.current) setAsks(got);
      }
      if (on) timer = setTimeout(() => void tick(), EVERY_MS);
    };
    void tick();
    return () => { on = false; clearTimeout(timer); };
  }, [token, read]);
  const answer = async (ask: CredentialAsk, share: boolean) => {
    if (!token || !agentAddress || !asks || working.current) return;
    working.current = true; setBusy(ask.id); setSaid(null);
    const host = verifierHost(ask) ?? ask.host;
    let out: keyof typeof SAID = 'failed';
    try {
      const owner = agentAddress as Address;
      if (share) out = await approveCredentialAsk(token, owner, asks, ask, async (digest) => (await signHashFor(resolveVia(profile?.credential, session?.via), owner, { token }))(digest));
      else if (await declineCredentialAsk(token, ask.id)) out = 'declined';
    } catch { /* said below */ }
    const now = await read();
    if (now && now !== 'off') setAsks(now);
    setSaid({ text: SAID[out](host), bad: out !== 'presented' && out !== 'declined' });
    working.current = false; setBusy(null);
  };
  const waiting = asks?.requests.filter((a) => verifierHost(a)) ?? [];
  if (!waiting.length && !said) return null;
  return (
    <Section title="Credential requests" testId="credential-requests">
      {said && (said.bad ? <ErrorNote>{said.text}</ErrorNote> : <p role="status" data-testid="credential-request-said">{said.text}</p>)}
      {waiting.map((ask) => {
        const host = verifierHost(ask)!, shown = shownCredentials(ask), lacks = ask.missing.length > 0;
        return (
          <article key={ask.id} className="ui-card" data-testid="credential-request" aria-busy={busy === ask.id} aria-label={`Request from ${host}`}>
            <h3 className="ui-card-title" style={{ margin: 0, overflowWrap: 'anywhere' }}>{host} asks to see {shown.length === 1 ? 'a credential' : `${shown.length} of your credentials`}</h3>
            <ul style={{ margin: 'var(--sp-3) 0', paddingLeft: '1.2rem' }}>
              {shown.map((c) => (
                <li key={c.typeId} style={{ overflowWrap: 'anywhere' }}>
                  <strong>{c.title}</strong>{c.detail && `: ${c.detail}`}
                  {c.expires && <Meta>{" "}Expires {c.expires}</Meta>}
                  {!c.held && <Meta>You do not have this one, or it has expired.</Meta>}
                </li>
              ))}
            </ul>
            <Meta>{lacks ? 'You can only share all of what was asked for. Get the missing credential first, or say no.'
              : `Only ${host} can use this answer, and only once. It will also see your agent’s account address.`}</Meta>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem', marginTop: 'var(--sp-3)' }}>
              {!lacks && <Button variant="primary" disabled={busy !== null} data-testid="credential-request-share" onClick={() => void answer(ask, true)}>{busy === ask.id ? 'Sharing…' : 'Share'}</Button>}
              <Button disabled={busy !== null} data-testid="credential-request-decline" onClick={() => void answer(ask, false)}>Say no</Button>
            </div>
          </article>
        );
      })}
    </Section>
  );
}
