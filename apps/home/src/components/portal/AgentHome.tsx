'use client';

import { useEffect, useState, type ReactNode, type ComponentType } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import type { PrivateRecordKind } from '@ap-home/shared/private-agent';
import { closePrivateSession, resumePrivateSession, type ReservedSession } from '../../home/private-sign-in';
import { verificationElapsed, signalPrivateChange } from '../../lib/private-sign-in';
import { forgetAppRequest, waitingAppRequest } from '../../lib/app-return';
import { knownRelyingClient } from '../../lib/relying-clients';
import { whitelabel } from '../../whitelabel/config';
import { FullHomeSetup } from '../FullHomeSetup';
import { personRouteAvailable } from './person-availability';
import { Button, Card, LinkButton, PageHead, Toolbar } from '../../ui';
import { useSession, ReservedSessionProvider } from '../../context/session';
import { BotIcon, CheckCircleIcon, DatabaseIcon, HistoryIcon, IdCardIcon,
  SettingsIcon, UserIcon, MailIcon } from '../shared/Icons';
import { AgentRecords } from './AgentRecords';
import { PersonalSearch } from './AgentHomeTools';
import type { NavItem } from './nav';

function item(href: string, label: string, Icon: NavItem['Icon']): NavItem {
  return { id: href, href, label, Icon, status: 'live' };
}

export const collections = {
  profile: item('/profile', 'Profile', UserIcon),
  contact: item('/friends', 'Friends', MailIcon),
  task: item('/work', 'Work', CheckCircleIcon),
  note: item('/library', 'Library', DatabaseIcon),
  memory: item('/memory', 'Memory', HistoryIcon),
  playbook: item('/playbook', 'Playbook', BotIcon),
  credential: item('/credentials', 'Credentials', IdCardIcon),
  setting: item('/settings', 'Settings', SettingsIcon),
} satisfies Record<PrivateRecordKind, NavItem>;

// Authenticate before rendering any routed children. A stale private cookie
// must never trigger the ordinary session's automatic onboarding.
export function ReservedGate({ children }: { children: ReactNode }) {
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
  return <ReservedSessionProvider key={session.agent} reserved={session} signOut={signOut}>
    <AppWaiting session={session}>{children}</AppWaiting>
  </ReservedSessionProvider>;
}

/** An app sent this person here and needs a deployed account: set it up and go back, or decline and use Home. */
function AppWaiting({ session, children }: { session: ReservedSession; children: ReactNode }) {
  const [app, setApp] = useState<string | null>(null);
  useEffect(() => { const path = waitingAppRequest(); setApp(path && appNameOf(path)); }, []);
  if (!app) return children;
  const decline = () => { forgetAppRequest(); if (window.location.search) window.location.replace('/'); else setApp(null); };
  return <main className="portal-main"><PageHead title={app} />
    {session.method === 'google'
      ? <Card><p>{app} needs a deployed account. Open {app} again and choose Google there to set one up.</p>
          <Toolbar><Button onClick={decline}>Not now</Button></Toolbar></Card>
      : <FullHomeSetup session={session} app={app} cancel={decline} />}
  </main>;
}
function appNameOf(path: string): string {
  const q = new URL(path, window.location.origin).searchParams, id = q.get('client_id')!;
  return (whitelabel.relyingApps.find((a) => a.client_id === id) ?? knownRelyingClient(id))?.name ?? new URL(q.get('redirect_uri')!, window.location.origin).host;
}

export function PersonPageGuard({ children }: {children: ReactNode}) {
  const pathname = usePathname();
  const params = useSearchParams();
  if (params.size) return <Unavailable request />;
  return personRouteAvailable(pathname) ? children : <Unavailable />;
}

// Each page chooses its supported operations before mounting hooks that
// depend on a regular session. The URL, navigation and router stay the same.
type PersonalSection = Exclude<PrivateRecordKind, 'profile' | 'credential' | 'setting'> | 'search' | 'records';
export function withPersonalSection(section: PersonalSection, Connected: ComponentType) {
  return function SessionPage() {
    const { reserved } = useSession();
    if (!reserved) return <Connected />;
    const { agent } = reserved;
    return <div className="person-records">
      {section === 'search' || section === 'records'
        ? <PersonalSearch agent={agent} collections={collections} records={section === 'records'} />
        : <AgentRecords key={agent + section} agent={agent} kind={section} />}
    </div>;
  };
}

function Unavailable({ request }: { request?: boolean }) {
  return <><PageHead title={request ? 'Review this request separately' : 'This area needs a deployed account'} />
    <Card><p>{request ? 'This session cannot approve app requests or sign you into other services. No approval was sent.' :
      'Public registration, custody changes and connected services use a deployed account. You can keep using your personal pages here.'}</p>
      <Toolbar><Link href="/" prefetch={false} className="ui-btn ui-btn--primary">Back to Today</Link>
        <Link href="/security" prefetch={false}>Account options</Link></Toolbar>
    </Card></>;
}
