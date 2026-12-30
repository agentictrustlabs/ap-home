'use client';
import { withPersonalSection } from '../../../src/components/portal/AgentHome';
// Person portal — My Work (spec 334 §7): allocations awaiting commitment,
// active commitments, and pending decision requests across every organization
// this person belongs to — plus the Home Request composer (spec 334 §5).
import { MyWorkView } from '../../../src/components/portal/work/MyWorkView';
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { OwnList } from '../../../src/components/portal/OwnList';
import { useSession } from '../../../src/context/session';

// Spec 473: the person's own tasks sit above the work they owe an organization. The same list in every account state.
function MyWorkPage() {
  const { reserved } = useSession();
  return <>
    <SectionShell title="My tasks" description="Things you mean to do. Yours alone: nobody assigns them and nobody is told.">
      <OwnList kind="task" heading="Tasks" emptyWords="Nothing on your list yet." />
    </SectionShell>
    {reserved
      ? <SectionShell title="My Work"><p className="manage-card-blurb">Work you take on for an organization opens when your account is deployed.</p></SectionShell>
      : <MyWorkView />}
  </>;
}

export default withPersonalSection('task', MyWorkPage);
