'use client';
import { useCallback } from 'react';
import { matchingSignInEmail } from '../../home/sign-in-email';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { readVerifiedEmails } from '../../home/credentials';
import { loadImpactProfile } from '../../profile-store';
import { ConfirmSession } from './ConfirmSession';
import { FederatedCredentials } from './FederatedCredentials';
import { CommonsNameCard, usePersonNameRoute } from './naming/CommonsNameCard';
import { resolveVia } from '../../home/onboarding';
import { NEW_PERSON_TLD } from '../../lib/domain';

// A profile and the linked channels can contain different addresses. Keep
// either source usable if the other is unavailable.
async function savedEmails(person: Address) {
  const [channels, profile] = await Promise.allSettled([readVerifiedEmails(person), loadImpactProfile(person)]);
  const addresses = channels.status === 'fulfilled' ? channels.value : [];
  const email = profile.status === 'fulfilled' ? profile.value.contact?.email?.trim().toLowerCase() : undefined;
  if (!email && !addresses.length && (channels.status === 'rejected' || profile.status === 'rejected'))
    throw Error('saved_email_unavailable');
  return [...new Set(email ? [...addresses, email] : addresses)];
}

export function PersonalEmailCredentials({ onConnect = false }: { onConnect?: boolean }) {
  const { session, profile, agentAddress, agentDeployed, agentName, credentialCheckReady, signInEmail, refreshProfile } = useSession();
  const route = usePersonNameRoute(NEW_PERSON_TLD);
  const token = session?.token;
  const agent = profile?.agent;
  const readSignInEmail = useCallback(async () => {
    if (agent && token && agentAddress)
      return matchingSignInEmail(token, agent, signInEmail, () => savedEmails(agentAddress));
  }, [token, agent, agentAddress, signInEmail]);
  if (!session || !agentAddress || !agentDeployed) return null;
  if (!credentialCheckReady) return onConnect ? null : <p role="status">Preparing access to your vault…</p>;
  return <FederatedCredentials key={agentAddress} token={session.token} onConnect={onConnect}
    refreshAccess={async () => {
      // The normal Home grant and its session leaf are separate from mailbox consent.
      // As in the Library, an old grant may still report current. Refresh only on a click.
      const { activateInteractionsIfNeeded, resolveVia } = await import('../../home/onboarding');
      const via = resolveVia(profile?.credential, session.via);
      const refreshed = await activateInteractionsIfNeeded(agentAddress, via, { token: session.token }, true);
      if (!refreshed.ok || refreshed.skipped) throw Error('access_refresh_failed');
    }}
    grantMailbox={async () => {
      const { mailboxGrant } = await import('../../home/federated-mailbox-grant');
      return mailboxGrant(agentAddress,session.token,session.via,profile?.credential);
    }}
    readSignInEmail={readSignInEmail}
    {...(agentName ? { ownedName: agentName } : {})}
    {...(!onConnect && !agentName && route === 'commons' ? { claimName: (claimed: (name: string) => void) =>
      <CommonsNameCard owner={agentAddress} via={resolveVia(profile?.credential as string | undefined, session.via)}
        token={session.token} tld={NEW_PERSON_TLD} onDone={name => { void refreshProfile?.(); claimed(name); }} /> } : {})}
    readSavedEmails={() => savedEmails(agentAddress)}
    confirmCustody={<ConfirmSession action="manage federation credentials" />} />;
}
