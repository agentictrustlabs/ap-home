'use client';
import { ReservedCredentials, credentialsDescription } from '../../../src/components/portal/ReservedSections';
// Your badges — the verifiable credentials your agent holds (the person's page; an organization's is
// `org/[org]/credentials`). Read from your own vault over your session and from your Library.
import { useMemo } from 'react';
import type { Address } from '@agenticprimitives/types';
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { PersonalCredentials } from '../../../src/components/portal/PersonalCredentials';
import { membershipEnabled, OrganizationMembership } from '../../../src/components/portal/OrganizationMembership';
import { CredentialRequests } from '../../../src/components/portal/CredentialRequests';
import { CredentialBadges, type BadgeSources } from '../../../src/components/portal/CredentialBadges';
import { useSession } from '../../../src/context/session';
import { listPersonRecords, readPersonRecord } from '../../../src/profile-store';
import { libraryBadgeReader } from '../../../src/lib/credential-badge-sources';
import { Empty } from '../../../src/ui';

function CredentialsPage() {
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
    <SectionShell title="Credentials" description={credentialsDescription}>
      {sources && <CredentialRequests />}
      {sources && <PersonalCredentials />}
      {sources && <OrganizationMembership />}
      {sources ? <CredentialBadges key={sources.holder} sources={sources} whose="your" /> : <Empty>Sign in to see your credentials.</Empty>}
    </SectionShell>
  );
}

export default function CredentialsRoute() {
  const { reserved } = useSession();
  return reserved ? <ReservedCredentials session={reserved} membershipEnabled={membershipEnabled} /> : <CredentialsPage />;
}
