'use client';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { readVerifiedEmails } from '../../home/credentials';
import { loadImpactProfile } from '../../profile-store';
import { ConfirmSession } from './ConfirmSession';
import { FederatedCredentials } from './FederatedCredentials';

// Read private addresses only when the person asks. A channel or a profile field
// is a typing aid. Only the federation can establish mailbox access for this offer.
async function savedEmails(person: Address) {
  const channels = await readVerifiedEmails(person);
  if (channels.length) return channels;
  const email = (await loadImpactProfile(person)).contact?.email?.trim();
  return email ? [email] : [];
}

// Only the private status projection is read on entry. The user chooses
// whether to use a saved address and whether to request a new code.
export function PersonalEmailCredentials({ onConnect = false }: { onConnect?: boolean }) {
  const { session, profile, agentAddress, agentDeployed, credentialCheckReady } = useSession();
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
    readSavedEmails={() => savedEmails(agentAddress)}
    confirmCustody={<ConfirmSession action="manage federation credentials" />} />;
}
