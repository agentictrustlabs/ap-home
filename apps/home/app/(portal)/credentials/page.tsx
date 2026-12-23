'use client';
// Your badges — the verifiable credentials your agent holds (the person's page; an organization's is
// `org/[org]/credentials`). Read from your own vault over your session and from your Library.
import { useMemo } from 'react';
import type { Address } from '@agenticprimitives/types';
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { ConfirmSession } from '../../../src/components/portal/ConfirmSession';
import { FederatedCredentials } from '../../../src/components/portal/FederatedCredentials';
import { CredentialBadges, type BadgeSources } from '../../../src/components/portal/CredentialBadges';
import { useSession } from '../../../src/context/session';
import { readVerifiedEmails } from '../../../src/home/credentials';
import { loadImpactProfile, listPersonRecords, readPersonRecord } from '../../../src/profile-store';
import { libraryBadgeReader } from '../../../src/lib/credential-badge-sources';
import { Empty } from '../../../src/ui';

// Read private addresses only when the person asks. A channel or a profile field
// is a typing aid. Only the federation can establish mailbox access for this offer.
async function savedEmails(person: Address) {
  const channels = await readVerifiedEmails(person);
  if (channels.length) return channels;
  const email = (await loadImpactProfile(person)).contact?.email?.trim();
  return email ? [email] : [];
}

export default function CredentialsPage() {
  const { session, agentAddress } = useSession();
  const token = session?.token ?? null;
  const sources = useMemo<BadgeSources | null>(() => {
    if (!agentAddress || !token) return null;
    const person = agentAddress as Address;
    return {
      holder: person,
      listVault: () => listPersonRecords(person),
      readVault: (t) => readPersonRecord(person, t),
      listLibrary: libraryBadgeReader(token, person),
    };
  }, [agentAddress, token]);
  return (
    <SectionShell title="Credentials" description="Verifiable credentials other agents issued to you, and what backs each one.">
      {sources && token && agentAddress && <FederatedCredentials key={sources.holder} token={token}
        readSavedEmails={() => savedEmails(agentAddress)}
        confirmCustody={<ConfirmSession action="manage federation credentials" />} />}
      {sources ? <CredentialBadges sources={sources} whose="your" /> : <Empty>Sign in to see your credentials.</Empty>}
    </SectionShell>
  );
}
