'use client';
import { withPersonalSection } from '../../../src/components/portal/AgentHome';
// Personal vault-records page (spec 315 Manage) — the person's own analog of the org Records page
// (`app/(portal)/org/[org]/records`). Reads the person's OWN self-readable capability records.
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { PersonVaultReader } from '../../../src/components/portal/PersonVaultReader';
import { PrivateArchive } from '../../../src/components/portal/PrivateArchive';

function RecordsPage() {
  return (
    <SectionShell title="Records">
      <PrivateArchive />
      <PersonVaultReader />
    </SectionShell>
  );
}

export default withPersonalSection('records', RecordsPage);
