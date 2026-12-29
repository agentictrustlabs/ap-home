'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type { ReservedSession } from '../../home/private-sign-in';
import { PersonAskFlyout } from './ask/PersonAskFlyout';
import { personRouteAvailable } from './person-availability';
import { ReadyProvider } from '../../ui/ready';
import { HomeFooter } from '../shared/HomeFooter';
import { whitelabel } from '../../whitelabel/config';
import { useSession } from '../../context/session';
import { nameLabel } from '../../lib/domain';
import { portalNavigation } from './nav';
import { PortalTopbar } from './PortalTopbar';
import { PortalSidebar } from './PortalSidebar';
import { PortalBottomNav } from './PortalBottomNav';

type Props = {
  workspace?: Parameters<typeof portalNavigation>[1];
  header?: Omit<ComponentProps<typeof PortalTopbar>, 'brandName'>;
  dock?: ReactNode;
  notice?: ReactNode;
  overlay?: ReactNode;
  children: ReactNode;
};

export function PortalFrame(props: Props) {
  const { reserved } = useSession();
  if (!reserved) return <Frame {...props} />;
  return <PersonFrame key={reserved.agent + ':' + reserved.method + ':' + reserved.expires} owner={reserved}>
    {props.children}
  </PersonFrame>;
}

// A private conversation belongs to this signed-in person. No listener for
// injected commands, app requests, external addressees or parked runs.
function PersonFrame({ owner, children }: { owner: ReservedSession; children: ReactNode }) {
  const { session, agentAddress } = useSession();
  const path = usePathname();
  const params = useSearchParams();
  const toggle = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<'ask' | 'menu' | null>(null);
  const allowed = !session && owner.agent === agentAddress && !!owner.expires && owner.expires > Date.now()/1000 &&
    !params.size && personRouteAvailable(path);
  const open = allowed && panel === 'ask';
  useEffect(() => { setPanel(null); }, [path, allowed]);
  function close() {
    setPanel(null);
    toggle.current?.focus();
  }
  return <Frame header={{
    menuOpen: panel === 'menu', onMenuOpenChange: show => setPanel(current => show ? 'menu' : current === 'menu' ? null : current),
    askOpen: open, askToggleRef: toggle, ...(allowed && { onToggleAsk: () => setPanel(open ? null : 'ask') }),
  }} overlay={open && <PersonAskFlyout key={path} session={owner} onClose={close}/>}>
    {children}
  </Frame>;
}

// Both authentication paths use the same navigation, menus, panes and layout.
function Frame({ workspace, header, dock, notice, children, overlay }: Props) {
  const pathname = usePathname();
  const { reserved, personName, agentName } = useSession();
  const { tabs, ...navigation } = portalNavigation(whitelabel, workspace, !!reserved);
  return <div className="portal-root" data-testid={reserved ? 'personal-home' : undefined}>
    <PortalTopbar brandName={whitelabel.brand.name} {...header} />
    {dock}
    <div className="portal-body">
      <PortalSidebar {...navigation} personName={personName ?? (agentName ? nameLabel(agentName) : null)} />
      <main className="portal-main">
        {notice}
        <ReadyProvider key={pathname}>{children}</ReadyProvider>
        <HomeFooter />
      </main>
    </div>
    <PortalBottomNav {...navigation} tabs={tabs} />
    {overlay}
  </div>;
}
