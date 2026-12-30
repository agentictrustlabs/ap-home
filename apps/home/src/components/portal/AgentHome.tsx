'use client';

import { useEffect, useState, type ReactNode, type ComponentType } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import type { PrivateRecordKind } from '@ap-home/shared/private-agent';
import { closePrivateSession, resumePrivateSession, type ReservedSession } from '../../home/private-sign-in';
import { verificationElapsed, signalPrivateChange } from '../../lib/private-sign-in';
import { chooseAccount, forgetAppRequest, googleSetupPath, openWorkspaceReview, setupApp, setupFeature, waitingAppRequest, type SetupTarget } from '../../lib/app-return';
import { clearPendingEnroll, readPendingEnroll } from '../onboarding/pending-enroll';
import { DEPLOYMENT_EPOCH } from '../../lib/chain';
import { FullHomeSetup } from '../FullHomeSetup';
import { ReservedAppConsent } from '../ReservedAppConsent';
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
  const pathname = usePathname(), query = useSearchParams();
  // Keep the private provider mounted across ordinary personal pages.
  const request = pathname === '/' || setupFeature(pathname) ? pathname + '?' + query.toString() : '';
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState('');
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    let active = true, timeout: number | undefined, current: ReservedSession | undefined;
    const end = () => {
      active = false;
      forgetAppRequest();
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
    // "Use a different account" in an app: this session ends first, then the same request shows the ways to sign in.
    if (chooseAccount()) {
      void closePrivateSession().then(() => { signalPrivateChange(); window.location.reload(); }, () => { if (active) end(); });
      return () => { active = false; };
    }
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
    forgetAppRequest();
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
  return <ActivationRequest key={session.agent + request} session={session}>
    <ReservedSessionProvider reserved={session} signOut={signOut}>{children}</ReservedSessionProvider>
  </ActivationRequest>;
}

// Resolve only a normal sign-in or the precise return from Google. A private
// workspace prompt has its own route and is never an invitation to activate.
function ActivationRequest({ session, children }: { session: ReservedSession; children: ReactNode }) {
  const [returning] = useState(() => googleSetupPath(session, DEPLOYMENT_EPOCH));
  const [path] = useState(() => returning ?? waitingAppRequest(session.agent));
  const [target, setTarget] = useState<SetupTarget | null>();
  // Deployment is this person's choice when the app works without it (spec 471). Google's return means they chose it.
  useEffect(() => {
    if (!path) {
      // An error response, a different destination or a stale session cannot
      // carry an old request into the next visit to Today.
      forgetAppRequest();
      return;
    }
    if (path === '/') return;
    let active = true;
    // Email and Google also keep an ordinary enrollment for deployed users.
    // Once this specific sign-in resolves here, it cannot resume that way.
    const query = new URLSearchParams(path.slice(2));
    if (query.has('workspace_key')) {
      const pending = readPendingEnroll()?.enroll;
      if (pending && pending.aud === query.get('client_id') && pending.state === query.get('state') &&
          pending.codeChallenge === query.get('code_challenge')) clearPendingEnroll();
    }
    const feature = setupFeature(path);
    if (feature) setTarget(feature);
    else void setupApp(path).then(app => {
      if (!active) return;
      if (app?.workspaceReview) {
        forgetAppRequest();
        if (returning) return setTarget(null);
        if (session.method === 'email' || session.method === 'google') {
          try { return openWorkspaceReview(app.workspaceReview, session.agent); }
          catch { return setTarget(null); }
        }
      }
      if (!app) forgetAppRequest();
      setTarget(app);
    });
    return () => { active = false; };
  }, [path, returning, session.agent, session.method]);
  if (!path) {
    const { pathname, search, hash } = window.location;
    const feature = !search && !hash && setupFeature(pathname);
    if (!feature) return children;
    return <main className="portal-main"><FullHomeSetup session={session} target={feature}
      cancel={() => window.location.replace(pathname === '/naming' ? '/settings' : '/security')} /></main>;
  }
  const decline = () => { forgetAppRequest(); window.location.replace('/'); };
  if (path !== '/' && target === undefined) return <p role="status">Checking the request…</p>;
  if (target === null) return <main className="portal-main"><PageHead title="Could not verify this request" />
    <Card><p>No changes were made. Open the app to try again.</p><Button onClick={decline}>Back to Home</Button></Card>
  </main>;
  if (target?.workspaceReview) return <main className="portal-main"><PageHead title={'Continue to ' + target.label} />
    <Card><p>Sign in with the email or Google account that received your invitation.</p>
      <Button variant="primary" onClick={() => window.location.replace(target.path + '&prompt=select_account')}>Choose another account</Button>
      <Button onClick={decline}>Cancel</Button></Card>
  </main>;
  if (target?.reserved && !returning) return <main className="portal-main">
    <ReservedAppConsent session={session} target={target} cancel={decline} />
  </main>;
  return <main className="portal-main">
    <FullHomeSetup session={session} target={target} returning={!!returning} cancel={decline} />
  </main>;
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
    // The Library is the same page over the same records before deployment (Ring 0 spec 472 step 2).
    // Tasks, the address book and playbook drafts are the same pages too (spec 473).
    if (!reserved || section === 'note' || section === 'memory' || section === 'task' || section === 'contact' || section === 'playbook') return <Connected />;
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
