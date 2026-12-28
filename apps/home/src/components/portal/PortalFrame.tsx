'use client';

import { usePathname } from 'next/navigation';
import type { ComponentProps, ReactNode } from 'react';
import { ReadyProvider } from '../../ui/ready';
import { HomeFooter } from '../shared/HomeFooter';
import { PortalSidebar } from './PortalSidebar';
import { PortalBottomNav } from './PortalBottomNav';

type Props = ComponentProps<typeof PortalSidebar> & ComponentProps<typeof PortalBottomNav> & {
  topbar: ReactNode;
  notice?: ReactNode;
  overlay?: ReactNode;
  children: ReactNode;
  reserved?: boolean;
};

export function PortalFrame({ groups, panes, workspaceName, personName, footer, tabs,
  topbar, notice, children, overlay, reserved }: Props) {
  const pathname = usePathname();
  const navigation = { groups, panes, workspaceName };
  return <div className={reserved ? 'portal-root personal-home' : 'portal-root'} data-testid={reserved ? 'personal-home' : undefined}>
    {topbar}
    <div className="portal-body">
      <PortalSidebar {...navigation} personName={personName} footer={footer} />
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
