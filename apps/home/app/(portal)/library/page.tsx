'use client';
import { withPersonalSection } from '../../../src/components/portal/AgentHome';
import { LibrarySection } from '../../../src/components/portal/LibrarySection';

function LibraryPage() {
  return <LibrarySection />;
}

export default withPersonalSection('note', LibraryPage);
