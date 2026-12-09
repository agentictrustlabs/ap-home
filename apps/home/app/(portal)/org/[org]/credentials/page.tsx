'use client';
import { use } from 'react';
import { OrgCredentialsSection } from '../../../../../src/components/portal/settings/org-manage';
export default function OrgCredentialsPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = use(params);
  return <OrgCredentialsSection orgSa={org} />;
}
