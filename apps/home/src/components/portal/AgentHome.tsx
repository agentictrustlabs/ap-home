'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import type { Hex } from 'viem';
import type { PrivateRecordKind, PrivateRecordMeta } from '@ap-home/shared/private-agent';
import { closePrivateSession, resumePrivateSession, type ReservedSession } from '../../home/private-sign-in';
import { verificationElapsed, signalPrivateChange } from '../../lib/private-sign-in';
import { listRecords, RECORD_CHANGE } from '../../home/agent-records';
import { CHAIN_ID } from '../../lib/chain';
import { whitelabel } from '../../whitelabel/config';
import { Button, Card, Chip, ErrorNote, LinkButton, PageHead, ReadyProvider, Section, Toolbar } from '../../ui';
import { BrandShield } from '../shared/BrandShield';
import { HomeFooter } from '../shared/HomeFooter';
import { BotIcon, CheckCircleIcon, DatabaseIcon, HistoryIcon, HomeIcon, IdCardIcon, LinkIcon, LockIcon,
  SearchIcon, SettingsIcon, ShieldIcon, UserIcon, MailIcon, ChevronRightIcon } from '../shared/Icons';
import { PrivateAgentActions } from '../PrivateAgentActions';
import { PortalBottomNav } from './PortalBottomNav';
import { PortalSidebar } from './PortalSidebar';
import { AgentRecords } from './AgentRecords';
import { AgentCredentials } from './AgentCredentials';
import { AgentIdentity, AgentSettings, PersonalSearch, type Shortcut } from './AgentHomeTools';
import type { NavGroup, NavItem } from './nav';

function item(href: string, label: string, Icon: NavItem['Icon']): NavItem {
  return { id: href, href, label, Icon, status: 'live' };
}

export const collections = {
  profile: item('/profile', 'Profile', UserIcon),
  contact: item('/friends', 'Contacts', MailIcon),
  task: item('/work', 'Tasks', CheckCircleIcon),
  note: item('/library', 'Library', DatabaseIcon),
  memory: item('/memory', 'Memory', HistoryIcon),
  playbook: item('/playbook', 'Playbook', BotIcon),
  credential: item('/credentials', 'Credentials', IdCardIcon),
  setting: item('/settings', 'Settings', SettingsIcon),
} satisfies Record<PrivateRecordKind, NavItem>;
const { profile, contact, task, note, memory, playbook, credential, setting } = collections;
const today = item('/', 'Today', HomeIcon), search = item('/search', 'Search', SearchIcon);
const grants = item('/grants', 'Grants', LinkIcon), security = item('/security', 'Security', ShieldIcon);
const groups: NavGroup[] = [
  { items: [today, search] },
  { heading: 'Personal', items: [task, note, contact, memory, playbook] },
  { heading: 'Your agent', items: [profile, credential, grants, security, setting] },
];
const tabs = [today, task, note, credential];
const agentLabel = (agent: string) => agent.slice(0, 6) + '…' + agent.slice(-4);

// Do not mount ordinary page children, even briefly. They assume an AgentSession
// and may begin provisioning, session exchange or credential delivery on mount.
export function AgentHome() {
  const [session, setSession] = useState<ReservedSession>();
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState('');
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    let active = true, timeout: number | undefined, current: ReservedSession | undefined;
    const end = () => {
      active = false;
      setSession(undefined);
      setNotice('Sign in again to continue. If you signed in in another tab, reload Home.');
    };
    const refresh = async () => {
      try {
        const next = await resumePrivateSession();
        if (!active) return;
        if (!next.expires || (current && (current.agent !== next.agent || current.method !== next.method ||
            current.expires !== next.expires))) return end();
        if (current) return;
        current = next;
        setSession({ ...next, elapsedMs: verificationElapsed() });
        timeout = window.setTimeout(end, Math.max(0, next.expires * 1000 - Date.now()));
      } catch { if (active) end(); }
    };
    const visible = () => { if (document.visibilityState === 'visible' && active) void refresh(); };
    const restored = (e: PageTransitionEvent) => { if (e.persisted) window.location.reload(); };
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ap:private-session') : null;
    if (channel) channel.onmessage = end;
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pageshow', restored);
    void refresh();
    return () => {
      active = false;
      clearTimeout(timeout);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pageshow', restored);
      channel?.close();
    };
  }, [attempt]);
  async function signOut() {
    setClosing(true);
    try {
      await closePrivateSession(session?.agent);
      signalPrivateChange();
      window.location.replace('/');
    } catch {
      setSession(undefined);
      setNotice('Could not confirm sign-out. Reload to check your session or sign in again.');
      setClosing(false);
    }
  }
  if (closing || !session && !notice) return <div className="fullbleed-spinner" role="status">
    <span className="spinner spinner-lg" />{closing ? 'Signing out…' : 'Opening Home…'}
  </div>;
  if (!session) return <main className="portal-main"><PageHead title="Home" />
    <Card><p role="status">{notice}</p><Toolbar>
      <LinkButton href="/" variant="primary">Reload Home</LinkButton>
      <LinkButton href="/private-agent">Sign in again</LinkButton>
      <Button onClick={() => { setNotice(''); setAttempt(a => a + 1); }}>Retry</Button>
    </Toolbar></Card>
  </main>;
  return <PersonalPortal key={session.agent} session={session} signOut={signOut} />;
}

// The only background collection reads. Other pages request data on demand.
function useFirst(agent: Hex, kind: 'profile' | 'setting') {
  const [value, setValue] = useState<PrivateRecordMeta | null | 'error'>();
  useEffect(() => {
    let generation = 0;
    const read = () => {
      const request = ++generation;
      void listRecords(agent, kind).then(rows => {
        if (generation === request) setValue(rows.length > 1 ? 'error' : rows[0] ?? null);
      }).catch(() => { if (generation === request) setValue('error'); });
    };
    const changed = (event: Event) => { if ((event as CustomEvent).detail === kind) read(); };
    read();
    window.addEventListener(RECORD_CHANGE, changed);
    return () => { ++generation; window.removeEventListener(RECORD_CHANGE, changed); };
  }, [agent, kind]);
  return value;
}

function PersonalPortal({ session, signOut }: { session: ReservedSession; signOut: () => void }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const { agent } = session;
  const [copied, setCopied] = useState('');
  const person = useFirst(agent, 'profile'), preference = useFirst(agent, 'setting');
  const name = person && person !== 'error' ? person.title : undefined;
  const short = agentLabel(agent);
  const kind = (Object.keys(collections) as PrivateRecordKind[]).find(k => collections[k].href === pathname);
  function page() {
    if (params.size > 0) return <Unavailable request />;
    if (kind === 'credential') return <>
      <PageHead title="Credentials" description="Store a private copy or inspect what another app is asking for." />
      <AgentCredentials agent={agent} chainId={CHAIN_ID} />
    </>;
    if (kind === 'setting') return <AgentSettings agent={agent} current={preference} />;
    if (pathname === '/contacts') return <AgentRecords agent={agent} kind="contact" />;
    if (kind) return <AgentRecords key={agent + kind} agent={agent} kind={kind} />;
    if (pathname === '/security' || pathname === '/agent') return <AgentIdentity session={session} />;
    if (pathname === '/search' || pathname === '/records') return <PersonalSearch agent={agent} collections={collections} />;
    if (pathname === '/grants') return <>
      <PageHead title="Grants" description="Manage one-time access to your display name." />
      <PrivateAgentActions method={session.method} agent={agent} defaultName={name} />
    </>;
    if (pathname !== '/' && pathname !== '/you') return <Unavailable />;
    const shortcuts: Record<Shortcut, NavItem> = { Tasks: task, Library: note, Contacts: contact, Credentials: credential };
    const favorite = preference && preference !== 'error' ? Object.values(shortcuts).find(x => x.label === preference.title) : undefined;
    const actions = [task, note, contact, credential, grants, playbook];
    if (favorite) actions.unshift(...actions.splice(actions.indexOf(favorite), 1));
    return <>
      <PageHead title="Today" description={new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date())}
        actions={<Link href="/search" prefetch={false} className="ui-btn ui-btn--secondary"><SearchIcon size={16} /> Search</Link>} />
      <Card className="personal-overview">
        <div className="personal-greeting"><span className="personal-mark"><LockIcon size={20} /></span>
          <div><h2>{name ? <>Welcome, <bdi>{name}</bdi></> : 'Your personal Home'}</h2>
          <p>Your agent is ready. You can work here without deploying its account.</p></div>
        </div>
        <Toolbar>
          <Link href="/profile" prefetch={false} className="ui-btn ui-btn--primary">{person === null ? 'Set up profile' : 'View profile'}</Link>
          <Link href="/security" prefetch={false} className="ui-btn ui-btn--secondary">Agent details</Link>
        </Toolbar>
        {session.elapsedMs !== undefined && <p className="ui-row-meta" role="status">Verified and opened in {(session.elapsedMs / 1000).toFixed(2)} seconds.</p>}
      </Card>
      {(person === 'error' || preference === 'error') && <ErrorNote>Some personal details could not be loaded. Refresh to retry.</ErrorNote>}
      <Section title="Quick access">
        <div className="personal-shortcuts">{actions.map(({ Icon, href, label }) =>
          <Link key={href} prefetch={false} href={href} className="ui-card">
            <Icon size={21} /><span>{label}</span><ChevronRightIcon size={16} />
          </Link>)}</div>
      </Section>
      <Section title="Your agent">
        <Card><Toolbar><Chip tone="ok">Private</Chip><bdi>{short}</bdi><Button size="sm" onClick={async () => {
            try { await navigator.clipboard.writeText(agent); setCopied('Address copied.'); }
            catch { setCopied('Open Agent details to select your address.'); }
          }}>Copy address</Button><span role="status">{copied}</span></Toolbar>
          <p>You choose what to share. Your display name and notes stay private when you save them.</p>
        </Card>
      </Section>
    </>;
  }
  return <div className="portal-root personal-home" data-testid="personal-home">
    <header className="portal-topbar">
      <div className="portal-topbar-l"><Link className="portal-brand" href="/" prefetch={false} aria-label="Today">
        <BrandShield size={26} /><span className="portal-brand-name">{whitelabel.brand.name}</span>
      </Link><Chip>Personal</Chip></div>
      <div className="portal-topbar-r">
        <Link className="personal-name" href="/profile" prefetch={false}><bdi>{name || short}</bdi></Link>
        <Button size="sm" onClick={signOut}>Sign out</Button>
      </div>
    </header>
    <div className="portal-body">
      <PortalSidebar groups={groups} footer={<Link href="/security" prefetch={false} className="nav-item">
        <LockIcon size={17} />Private · {short}</Link>} />
      <main className="portal-main"><ReadyProvider key={pathname}>{page()}</ReadyProvider><HomeFooter /></main>
    </div>
    <PortalBottomNav tabs={tabs} groups={groups} />
  </div>;
}

function Unavailable({ request }: { request?: boolean }) {
  return <><PageHead title={request ? 'Review this request separately' : 'This area needs a deployed account'} />
    <Card><p>{request ? 'This session cannot approve app requests or sign you into other services. No approval was sent.' :
      'Public registration, custody changes and connected services use a deployed account. You can keep using your personal pages here.'}</p>
      <Toolbar><Link href="/" prefetch={false} className="ui-btn ui-btn--primary">Back to Today</Link>
        <Link href="/security" prefetch={false}>Account options</Link></Toolbar>
    </Card></>;
}
