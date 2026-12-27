'use client';
// The signed-in person's own credentials at the top of their Credentials page.
//
// On an estate that issues its own credentials (Ring 0 spec 465 D11, D12) this is one list of three cards: Estate
// Member, Email Verified, Name Registered. Opening the page is a connection: the Home asks the estate for the first
// two in one request (it also asks right after sign-in, see context/session.tsx; the two share one answer).
//
// On an estate that issues none the page is what it was: the federation's card, which also asks the Commons station
// for Estate Member where that station still offers it.
import { useEffect } from 'react';
import { useSession } from '../../context/session';
import { useEstateCredentials } from '../../home/use-estate-credentials';
import { whitelabel } from '../../whitelabel/config';
import { AccountEmailCard } from './AccountEmailCard';
import { CredentialCards } from './CredentialCards';
import { beginFederatedStatus } from './FederatedCredentials';
import { PersonalEmailCredentials } from './PersonalEmailCredentials';
import { mutedText } from './theme';

export function PersonalCredentials({ pendingCheckDelaysMs }: {
  /** How long to wait before each further check while a credential is being issued. A test shortens it. */
  pendingCheckDelaysMs?: readonly number[];
} = {}) {
  const { session, agentAddress, agentDeployed, agentName, credentialCheckReady, signInEmail } = useSession();
  const token = session && agentAddress && agentDeployed ? session.token : null;
  // The runtime keeps what it is given in the person's vault, so the request waits for the vault to be ready.
  const { read, refresh } = useEstateCredentials(credentialCheckReady ? token : null, true);
  // The name card's read starts beside the estate's, not after it (Ring 0 spec 466 V2). The card below takes it.
  const ready = credentialCheckReady ? token : null;
  useEffect(() => { if (ready) beginFederatedStatus(ready); }, [ready]);
  if (!token) return null;
  if (!credentialCheckReady) return <p role="status">Preparing access to your vault…</p>;
  if (!read) return <p role="status">Checking your credentials…</p>;
  const estate = whitelabel.brand.name;
  if (read.kind === 'off') return <PersonalEmailCredentials />;
  if (read.kind === 'gate') return <>
    {read.gate === 'custody' && <p style={mutedText}>Sign in with a credential that controls your agent to see your membership of {estate}.</p>}
    <PersonalEmailCredentials />
  </>;
  return <PersonalEmailCredentials layout={(parts) => <>
    <CredentialCards read={read} parts={parts} token={token} estate={estate} agentName={agentName ?? undefined}
      signInEmail={signInEmail} refresh={() => refresh('connect')} {...(pendingCheckDelaysMs ? { pendingCheckDelaysMs } : {})} />
    <AccountEmailCard token={token} estate={estate} signInEmail={signInEmail} />
  </>} />;
}
