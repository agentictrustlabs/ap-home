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
  if (!session || !agentAddress || !agentDeployed || (onConnect && !credentialCheckReady)) return null;
  return <FederatedCredentials key={agentAddress} token={session.token} onConnect={onConnect}
    grantMailbox={async () => {
      const { mailboxGrant } = await import('../../home/federated-mailbox-grant');
      return mailboxGrant(agentAddress,session.token,session.via,profile?.credential);
    }}
    readSavedEmails={() => savedEmails(agentAddress)}
    confirmCustody={<ConfirmSession action="manage federation credentials" />} />;
}
