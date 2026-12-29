import type { Metadata } from 'next';
import { makeEnv } from '../_lib/env';
import { PrivateAgentSignIn } from '../../src/components/PrivateAgentSignIn';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Private agent', robots: { index: false, follow: false }, referrer: 'same-origin',
};

export default function PrivateAgentPage() {
  const enabled = !!makeEnv().PRIVATE_AGENT_GATE;
  return <main style={{ maxWidth: 620, margin: '4rem auto', padding: '0 1.25rem', overflowWrap: 'anywhere' }}>
    <h1>Private agent</h1>
    {enabled ? <PrivateAgentSignIn /> : <p>Private sign-in is unavailable on this Home.</p>}
  </main>;
}
