'use client';
import { SectionShell } from '../../../../../src/components/portal/SectionShell';
import { ComparisonRunner } from '../../../../../src/components/portal/ComparisonRunner';

export default function EvalsRunPage() {
  return (
    <SectionShell title="Comparison availability" description="Explore sample data and reports in this build.">
      <ComparisonRunner />
    </SectionShell>
  );
}
