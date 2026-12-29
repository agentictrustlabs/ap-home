import type { Metadata } from 'next';
import { WorkspaceAccess } from './workspace-access';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Workspace access', robots: { index: false, follow: false }, referrer: 'no-referrer',
};

export default function WorkspaceAccessPage() {
  return <main style={{ maxWidth: 620, margin: '3rem auto', padding: '0 1.25rem', overflowWrap: 'anywhere' }}>
    <h1>Workspace access</h1>
    <WorkspaceAccess />
  </main>;
}
