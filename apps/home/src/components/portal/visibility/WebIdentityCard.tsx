'use client';
// The person's agent at its own web address (Ring 0 spec 469 §4): publish it, see what is public, withdraw it. Off until
// she chooses, and only on a Home that has such addresses.
import { useCallback, useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../../context/session';
import { AGENT_WEB_ZONE, publishWebIdentity, readWebIdentity, withdrawWebIdentity, type WebIdentityOutcome, type WebIdentityStatus } from '../../../home/agent-web-identity';
import { resolveVia, signHashFor } from '../../../home/onboarding';
import { Button, ErrorNote, Meta, Section } from '../../../ui';

const SAID: Record<Exclude<WebIdentityOutcome, 'done'>, string> = {
  changed: 'This changed somewhere else in the meantime. Check what is shown now and try again.',
  name_required: 'Your agent needs a name of its own that answers at this address.',
  storage_not_enabled: 'Your agent cannot save this choice yet. Turn on interactions for your agent, then try again.',
  failed: 'This could not be completed. Try again.',
};
const day = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { dateStyle: 'long' });

export function WebIdentityCard() {
  const { session, agentAddress, agentDeployed, agentName, profile } = useSession();
  const token = AGENT_WEB_ZONE && session && agentAddress && agentDeployed ? session.token : null;
  const [now, setNow] = useState<WebIdentityStatus | null | 'unread'>(null);
  const [busy, setBusy] = useState<'publish' | 'withdraw' | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const read = useCallback(async () => { if (token) setNow(await readWebIdentity(token, agentName).catch(() => null) ?? 'unread'); }, [token, agentName]);
  useEffect(() => { setNow(null); void read(); }, [read]);
  if (!token) return null;
  const act = async (what: 'publish' | 'withdraw') => {
    if (busy || !now || now === 'unread') return;
    setBusy(what); setFailed(null);
    const owner = agentAddress as Address;
    const out = await (what === 'withdraw' ? withdrawWebIdentity(token)
      : publishWebIdentity(token, owner, now, async (digest) => (await signHashFor(resolveVia(profile?.credential, session?.via), owner, { token }))(digest))).catch(() => 'failed' as const);
    if (out !== 'done') setFailed(SAID[out]);
    await read(); setBusy(null);
  };
  const on = now && now !== 'unread' && now.state === 'published', host = now && now !== 'unread' ? now.publishedHost ?? now.host : null;
  return (
    <Section title="Web address" testId="web-identity">
      {failed && <ErrorNote>{failed}</ErrorNote>}
      {!now ? <Meta>Checking…</Meta> : now === 'unread' ? <ErrorNote>This could not be read. Nothing was changed.</ErrorNote> : on ? <>
        <p data-testid="web-identity-state">Your agent answers at <strong>{host}</strong>. Anyone can see its name, its account address and its agent card, and that they belong together.</p>
        <p><a href={`https://${host}/.well-known/did.json`} target="_blank" rel="noreferrer">Web identity</a>{' · '}<a href={`https://${host}/.well-known/agent-card.json`} target="_blank" rel="noreferrer">Agent card</a></p>
        <Meta>Published until {day(now.until!)}. It also ends if the name changes hands or one of your sign-in methods is removed.</Meta>
      </> : <>
        <p data-testid="web-identity-state">{now.state === 'ended' ? 'Your agent no longer answers at its web address. Publish again to restore it.'
          : now.state === 'withdrawn' ? 'Your agent does not answer at its web address. You withdrew it.' : 'Your agent does not answer at a web address.'}</p>
        {now.host ? <p>If you publish, other agents can find yours at <strong>{now.host}</strong> and check which account it belongs to. This links your name to your account in public, and people can keep copies after you withdraw.</p>
          : <p>Your agent needs a name first.</p>}
        <Meta>Your email, credentials and private records are never shown there.</Meta>
      </>}
      {now && now !== 'unread' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem', marginTop: 'var(--sp-3)' }}>
          {!on && now.host && <Button variant="primary" disabled={busy !== null} data-testid="web-identity-publish" onClick={() => void act('publish')}>{busy === 'publish' ? 'Publishing…' : 'Publish'}</Button>}
          {(on || now.state === 'ended') && <Button disabled={busy !== null} data-testid="web-identity-withdraw" onClick={() => void act('withdraw')}>{busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw'}</Button>}
        </div>
      )}
    </Section>
  );
}
