'use client';
import { use } from 'react';
import { ServiceAccessSection } from '../../../../../src/components/portal/ServiceWorkspace';
import { OrgStewardsPanel } from '../../../../../src/components/portal/OrgStewardsPanel';
import { useManagedAgents } from '../../../../../src/components/portal/ManagedAgents';
import { useSession } from '../../../../../src/context/session';
import { kindWordOf } from '../../../../../src/lib/agent-class';

export default function ServiceAccessPage({ params }: { params: Promise<{ agent: string }> }) {
  const { agent } = use(params);
  const { session } = useSession();
  const { agents } = useManagedAgents(session?.token ?? null, 'any');
  const row = agents.find((a) => a.agent.toLowerCase() === agent.toLowerCase());
  return (
    <>
      <ServiceAccessSection agent={agent} />
      {/* Who stewards it, and how another person comes to: the same invitation an organization uses. A workspace or
          a service is stewarded by the same kind of grant, so it gets the same list. */}
      <div style={{ marginTop: '1.5rem' }}>
        <OrgStewardsPanel org={agent} what={row ? kindWordOf(row.kind) || 'service' : 'service'} />
      </div>
    </>
  );
}
