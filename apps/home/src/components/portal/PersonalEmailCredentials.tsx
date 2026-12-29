'use client';
import { readClaim } from './naming/CommonsClaim';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { matchingSignInEmail } from '../../home/sign-in-email';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { readVerifiedEmails } from '../../home/credentials';
import { loadImpactProfile } from '../../profile-store';
import { ConfirmSession } from './ConfirmSession';
import { FederatedCredentials, type FederationParts } from './FederatedCredentials';
import { useEstateCredentials } from '../../home/use-estate-credentials';
import { CommonsNameCard, usePersonNameRoute } from './naming/CommonsNameCard';
import { resolveVia } from '../../home/onboarding';
import { NEW_PERSON_TLD } from '../../lib/domain';
import { PRIVATE_HOME_CREDENTIALS } from '../../lib/home-routing';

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

type Props = {
  onConnect?: boolean;
  /** The Credentials page on an estate that issues its own credentials places the ceremony's parts in its cards. */
  layout?: (parts: FederationParts, claimedName?: string) => ReactNode;
};

export function PersonalEmailCredentials(props: Props) {
  // A post-login prompt can also trigger the Commons Estate Member join.
  if (PRIVATE_HOME_CREDENTIALS && props.onConnect) return null;
  return <EmailCredentials {...props} />;
}

function EmailCredentials({ onConnect = false, layout }: Props) {
  const { session, profile, agentAddress, agentDeployed, agentName, credentialCheckReady, signInEmail, refreshProfile } = useSession();
  // The prompt after sign-in (`onConnect`) offers the federation's Email Verified. An estate that issues its own from
  // the sign-in code has nothing to prompt for: the Home has already asked. Read only for that prompt.
  const own = useEstateCredentials(onConnect && session && agentAddress && agentDeployed && credentialCheckReady ? session.token : null);
  const route = usePersonNameRoute(NEW_PERSON_TLD);
  const token = session?.token;
  const agent = profile?.agent;
  // A .me registration can precede the primary-name record. Reuse Naming's current owner check only
  // on the signed-in Credentials page. A claim is a candidate for the issuer, never a credential.
  const owner = !onConnect && layout && token && credentialCheckReady && agentDeployed && route === 'commons'
    ? agentAddress : null;
  const [registration, setRegistration] = useState<{ owner: Address; name: string } | null>(null);
  useEffect(() => {
    setRegistration(null);
    if (!owner) return;
    const controller = new AbortController();
    void readClaim(owner, NEW_PERSON_TLD, controller.signal).then(claim => {
      if (!controller.signal.aborted && claim.state === 'claimed' && claim.name)
        setRegistration({ owner, name: claim.name });
    }).catch(() => { /* Ownership was not confirmed. Leave the issuer's result alone. */ });
    return () => controller.abort();
  }, [owner, token]);
  const claimedName = registration && registration.owner === owner ? registration.name : undefined;
  const candidate = claimedName ?? agentName;
  const readSignInEmail = useCallback(async () => {
    if (agent && token && agentAddress)
      return matchingSignInEmail(token, agent, signInEmail, () => savedEmails(agentAddress));
  }, [token, agent, agentAddress, signInEmail]);
  if (!session || !agentAddress || !agentDeployed) return null;
  if (!credentialCheckReady) return onConnect ? null : <p role="status">Preparing access to your vault…</p>;
  if (onConnect) {
    // Not known yet, or the estate issues its own credentials: no federation prompt.
    if (!own.read || own.read.kind === 'blocked' || (own.read.kind === 'ready' && own.read.emailOffered)) return null;
  }
  return <FederatedCredentials key={agentAddress} token={session.token} onConnect={onConnect} {...(layout ? { layout: (parts: FederationParts) => layout(parts, claimedName) } : {})}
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
    {...(candidate ? { ownedName: candidate } : {})}
    {...(!onConnect && !candidate && route === 'commons' ? { claimName: (claimed: (name: string) => void, paid: (name: string) => void) =>
      <CommonsNameCard owner={agentAddress} via={resolveVia(profile?.credential as string | undefined, session.via)}
        token={session.token} tld={NEW_PERSON_TLD} onPaid={paid} onDone={name => { void refreshProfile?.(); claimed(name); }} /> } : {})}
    readSavedEmails={() => savedEmails(agentAddress)}
    confirmCustody={<ConfirmSession action="manage federation credentials" />} />;
}
