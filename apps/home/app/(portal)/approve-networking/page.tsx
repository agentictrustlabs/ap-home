'use client';
import { NetworkApproval } from '../../../src/components/portal/NetworkApproval';
import { whitelabel } from '../../../src/whitelabel/config';
import { useSession } from '../../../src/context/session';

export default function ApproveNetworkingPage() {
  const { agentAddress } = useSession();
  if (!whitelabel.relyingApps.some(a => a.client_id === 'saltexchange'))
    return <p>Networking approval is unavailable on this site.</p>;
  return (
    <div style={{ maxWidth: 560, margin: 'auto', padding: '1.5rem', lineHeight: 1.55 }}>
      <NetworkApproval key={agentAddress} />
    </div>
  );
}
