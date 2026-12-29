'use client';
// Keep the same page hierarchy without mounting issuance, control-plane or
// delegation readers until a deployed session is available.
import type { ReactNode } from 'react';
import type { ReservedSession } from '../../home/private-sign-in';
import { CHAIN_ID } from '../../lib/chain';
import { Button, Card, KeyValue, List, Meta, Row, Section, Toolbar } from '../../ui';
import { Panel } from '../../ui/panel';
import { PrivateAgentActions } from '../PrivateAgentActions';
import { FingerprintIcon, ShieldIcon, HistoryIcon, LinkIcon, LockIcon } from '../shared/Icons';
import { AgentCredentials } from './AgentCredentials';
import { AgentIdentity } from './AgentHomeTools';
import { SectionShell } from './SectionShell';

export const credentialsDescription = 'Verifiable credentials other agents issued to you, and what backs each one.';
export const grantsDescription = 'Every grant you have issued — apps reading your records (Claude and other connections among them), your friends, a coach, a runtime you custody — who holds each, what it permits, and whether the chain still honours it. Revoke here; it is refused everywhere after.';
export const securityDescription = 'How this home is protected, what needs you, and what changed — one row per page of the section.';

type Props = { session: ReservedSession };

function Unavailable({ children }: { children: ReactNode }) {
  return <div className="home-unavailable" role="group" aria-disabled="true">{children}</div>;
}

export function ReservedCredentials({ session, membershipEnabled }: Props & { membershipEnabled?: boolean }) {
  const proof = {
    'siwe-eoa': 'Your signature from MetaMask or another Ethereum app',
    email: 'Your email code',
    google: 'Google',
    passkey: 'Your passkey',
  }[session.method];
  return <SectionShell title="Credentials" description={credentialsDescription}>
    <Unavailable>
      <Section title="Credential requests">
        <p>Receiving and answering requests here requires account deployment. You can still inspect a request below.</p>
        <Toolbar><Button disabled>Share</Button><Button disabled>Say no</Button></Toolbar>
      </Section>
      <section aria-label="Your credentials" style={{ marginBottom: 'var(--sp-5)' }}>
        <Card title="Estate Member" head={<Meta>Unavailable</Meta>}>
          <p>{proof} verified your sign-in.</p>
          <p>To issue this credential, the estate must accept you as a member and check on the network
            that you control your agent’s account. Your account hasn’t been deployed, so the estate can’t make that check.</p>
        </Card>
        <Card title="Email Verified" head={<Meta>Requires deployment</Meta>}>
          <p>Proof that you control an email address.</p>
          <Button disabled>Verify my email</Button>
        </Card>
        <Card title="Name Registered" head={<Meta>Requires deployment</Meta>}>
          <p>Proof that your agent owns a registered name.</p>
          <Button disabled>Claim a name</Button>
        </Card>
      </section>
      {membershipEnabled && <Section title="Prove membership in an organization">
        <Card title="A private credential from your organization">
          <p>Checking membership here requires account deployment.</p>
          <Button disabled>Check membership</Button>
        </Card>
      </Section>}
    </Unavailable>
    <AgentCredentials agent={session.agent} chainId={CHAIN_ID} />
  </SectionShell>;
}

export function ReservedGrants({ session, personName }: Props & { personName?: string }) {
  return <SectionShell title="Grants" description={grantsDescription}>
    <Unavailable>
      <Section title="Grants issued">
        <p>Viewing and revoking on-chain grants requires account deployment.</p>
        <Button size="sm" disabled>Revoke</Button>
      </Section>
    </Unavailable>
    {session.method !== 'email' && <Unavailable>
      <Section title="Share your display name">
        <p>Issuing a display name grant requires an email sign-in. You can still use a grant below.</p>
        <Button disabled>Review grant</Button>
      </Section>
    </Unavailable>}
    <PrivateAgentActions method={session.method} agent={session.agent} defaultName={personName} />
    <Unavailable>
      <div className="dash-section" style={{ marginTop: '1.5rem' }}>
        <h2><LinkIcon size={16} /> Your delegations</h2>
        <p>Viewing delegations to and from organizations requires account deployment.</p>
        <List><Row title="Granted by you" /><Row title="Received by your organizations" /></List>
      </div>
    </Unavailable>
  </SectionShell>;
}

export function ReservedSecurity({ session }: Props) {
  const method = session.method === 'google' ? 'Google' : session.method === 'siwe-eoa' ? 'Ethereum signature' : session.method === 'email' ? 'Email code' : 'Passkey';
  return <SectionShell title="Security" description={securityDescription}>
    <Panel title="How this home is protected" icon={<ShieldIcon size={18} />} state="ready" testId="sec-posture">
      <div className="ui-panel-body">
        <KeyValue rows={[
          ['This session', method],
          ['Account', 'Undeployed'],
          ['Session ends', session.expires && new Date(session.expires * 1000).toLocaleTimeString()],
        ]} />
      </div>
    </Panel>
    <Panel title="This section" icon={<LockIcon size={18} />} state="ready" testId="sec-pages">
      <List>
        <Unavailable><Row title="Sign-in" meta="Changing sign-in methods and recovery settings requires deployment." side={<FingerprintIcon size={16} />} /></Unavailable>
        <Row href="/grants" title="Grants" meta={session.method === 'email' ? 'Share your display name, withdraw a grant or use one you received.' : 'Use a grant you received.'} side={<ShieldIcon size={16} />} />
        <Unavailable><Row title="Connected" meta="Connecting other accounts and apps requires deployment." side={<LinkIcon size={16} />} /></Unavailable>
        <Unavailable><Row title="Vault key" meta="Managing the key that protects your records requires deployment." side={<LockIcon size={16} />} /></Unavailable>
      </List>
    </Panel>
    <Unavailable>
      <Panel title="Recent security activity" icon={<HistoryIcon size={18} />} state="ready"
        aside={<Meta>All activity →</Meta>} testId="sec-activity">
        <div className="ui-panel-body">Viewing the security timeline requires account deployment.</div>
      </Panel>
    </Unavailable>
    <AgentIdentity key={session.agent} session={session} />
  </SectionShell>;
}
