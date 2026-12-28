'use client';

import { usePathname } from 'next/navigation';
import type { ComponentProps, ReactNode } from 'react';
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

// Both authentication paths use the same navigation, menus, panes and layout.
// The connected services supply live badges, workspace details and overlays.
export function PortalFrame({ workspace, header, dock, notice, children, overlay }: Props) {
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
