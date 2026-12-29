'use client';
// Keep the same page hierarchy without mounting deployed-only readers.
import { reservedAppsOn } from '../../lib/app-return';
import { ReservedApps } from '../ReservedAppConsent';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSession } from '../../context/session';
import { requestPerson } from '../../home/person-request';
import type { ReservedSession } from '../../home/private-sign-in';
import { CHAIN_ID } from '../../lib/chain';
import { Button, Card, ErrorNote, KeyValue, LinkButton, List, Meta, Row, Section, Toolbar } from '../../ui';
import { Panel } from '../../ui/panel';
import { PrivateAgentActions } from '../PrivateAgentActions';
import { FingerprintIcon, ShieldIcon, HistoryIcon, LinkIcon, LockIcon } from '../shared/Icons';
import { AgentCredentials } from './AgentCredentials';
import { ReservedEstateMember } from './ReservedEstateMember';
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
  return <SectionShell title="Credentials" description={credentialsDescription}>
    <Unavailable>
      <Section title="Credential requests">
        <p>Receiving and answering requests here requires account deployment. You can still inspect a request below.</p>
        <Toolbar><Button disabled>Share</Button><Button disabled>Say no</Button></Toolbar>
      </Section>
    </Unavailable>
    <section aria-label="Your credentials" style={{ marginBottom: 'var(--sp-5)' }}>
      <ReservedEstateMember session={session} />
      <Unavailable>
        <Card title="Email Verified" head={<Meta>Requires deployment</Meta>}>
          <p>Proof that you control an email address.</p>
          <Button disabled>Verify my email</Button>
        </Card>
      </Unavailable>
      <Card title="Name Registered" head={<Meta>Public name</Meta>}>
        <p>Proof that your agent owns a registered name.</p>
        <LinkButton href="/naming">Choose a public name</LinkButton>
      </Card>
    </section>
    {membershipEnabled && <Unavailable>
      <Section title="Prove membership in an organization">
        <Card title="A private credential from your organization">
          <p>Checking membership here requires account deployment.</p>
          <Button disabled>Check membership</Button>
        </Card>
      </Section>
    </Unavailable>}
    <AgentCredentials agent={session.agent} chainId={CHAIN_ID} />
  </SectionShell>;
}

// Checking access must never open the profile. Keep withdrawal available even
// when the chain reader cannot verify status. Profile owns the approval flow.
function ProfileAccess({ session: { agent, method, expires } }: Props) {
  const { refreshPersonName } = useSession();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function run(op: 'profile.status' | 'profile.disable') {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setConfirm(false);
    setNotice('');
    setError('');
    try {
      const result = await requestPerson(agent, { op }, request.signal);
      if (request.signal.aborted) return;
      if (!('op' in result) || result.op !== op || !expires || expires * 1000 <= Date.now() ||
          (result.enabled && result.expires !== expires)) throw Error('profile_status');
      if (op === 'profile.disable') {
        void refreshPersonName(null);
        setNotice('Profile access turned off for this session. Your saved details stay in your vault.');
      } else {
        setNotice(result.enabled
          ? 'At the last check, Home had profile access until ' + new Date(expires * 1000).toLocaleTimeString() + '.'
          : 'At the last check, profile access was off.');
      }
    } catch {
      setError(op === 'profile.disable' ? 'Home could not confirm that access ended. Try again or sign out.'
        : 'Could not check profile access. You can still turn it off.');
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  return <Section title="Profile access">
    <Card>
      <p>Home can read and save your profile in your vault with permission for this session.
        {' '}{method === 'email' || method === 'google'
          ? 'Opening Profile can enable access automatically. After you turn it off, you choose whether to enable it again.'
          : 'Open Profile to approve access with your wallet or passkey.'}</p>
      {confirm ? <>
        <p>Turn off profile access for this session? Workspace access and display name grants will stay unchanged.</p>
        <Toolbar>
          <Button variant="danger" onClick={() => void run('profile.disable')}>Confirm turn off</Button>
          <Button onClick={() => setConfirm(false)}>Cancel</Button>
        </Toolbar>
      </> : <Toolbar>
        <Button disabled={busy} onClick={() => void run('profile.status')}>Check profile access</Button>
        <Button disabled={busy} onClick={() => setConfirm(true)}>Turn off profile access</Button>
        <LinkButton href="/profile">Open Profile</LinkButton>
      </Toolbar>}
      {busy && <p role="status">Checking with Home…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Card>
  </Section>;
}

export function ReservedGrants({ session, personName }: Props & { personName?: string }) {
  // Read after the first render: the server cannot know this browser's own switch.
  const [appsOn, setAppsOn] = useState(false);
  useEffect(() => { const t = setTimeout(() => setAppsOn(reservedAppsOn()), 0); return () => clearTimeout(t); }, []);
  return <SectionShell title="Grants" description="Manage profile access, workspace sessions and one-time display name grants before deployment.">
    <Section title="Workspace access">
      <List><Row href="/workspace-access" title="Manage workspace access"
        meta="Review active workspace sessions and withdraw access. Completed actions stay in place." /></List>
    </Section>
    {appsOn && <ReservedApps session={session} />}
    <ProfileAccess key={session.agent + '/' + session.method + '/' + session.expires} session={session} />
    {session.method !== 'email' && <Unavailable>
      <Section title="Share your display name">
        <p>Issuing a display name grant requires an email sign-in. You can still use a grant below.</p>
        <Button disabled>Review grant</Button>
      </Section>
    </Unavailable>}
    <PrivateAgentActions key={session.expires} method={session.method} agent={session.agent} defaultName={personName} />
    <Unavailable>
      <Section title="On-chain grants">
        <p>Home shows on-chain grants and their revocation controls after deployment.</p>
        <Button size="sm" disabled>Revoke</Button>
      </Section>
      <div className="dash-section" style={{ marginTop: '1.5rem' }}>
        <h2><LinkIcon size={16} /> Your delegations</h2>
        <p>Home shows delegations to and from organizations after deployment.</p>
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
          ['Account', 'Private'],
          ['Session ends', session.expires && new Date(session.expires * 1000).toLocaleTimeString()],
        ]} />
      </div>
    </Panel>
    <Panel title="This section" icon={<LockIcon size={18} />} state="ready" testId="sec-pages">
      <List>
        <Row href="/security/sign-in" title="Sign-in" meta="Manage how you sign in to Home." side={<FingerprintIcon size={16} />} />
        <Row href="/grants" title="Grants" meta="Manage profile and workspace access or use a display name grant." side={<ShieldIcon size={16} />} />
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
