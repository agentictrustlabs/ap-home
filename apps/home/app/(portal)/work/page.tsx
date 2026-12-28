'use client';
import { withPersonalSection } from '../../../src/components/portal/AgentHome';
// Person portal — My Work (spec 334 §7): allocations awaiting commitment,
// active commitments, and pending decision requests across every organization
// this person belongs to — plus the Home Request composer (spec 334 §5).
import { MyWorkView } from '../../../src/components/portal/work/MyWorkView';

function MyWorkPage() {
  return <MyWorkView />;
}

export default withPersonalSection('task', MyWorkPage);
