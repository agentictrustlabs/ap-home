'use client';
import { ReservedGrants, grantsDescription } from '../../../src/components/portal/ReservedSections';
// Grants (spec 400 W2, B4) — every grant you have issued; revoke here.
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { GrantsPanel } from '../../../src/components/portal/GrantsPanel';
import { DelegationsList } from '../../../src/components/portal/DelegationsList';
import { useSession } from '../../../src/context/session';

function GrantsPage() {
  const { session } = useSession();
  return (
    <SectionShell title="Grants" description={grantsDescription}>
      <GrantsPanel />
      {/* spec 422 §6.1 (W1 move; W4 folds these into the list above): the site / membership / stewardship grants
          the person issued to organizations and apps, each revocable — they used to sit on /security. */}
      <DelegationsList token={session?.token ?? null} />
    </SectionShell>
  );
}

export default function GrantsRoute() {
  const { reserved, personName } = useSession();
  return reserved ? <ReservedGrants session={reserved} personName={personName ?? undefined} /> : <GrantsPage />;
}
