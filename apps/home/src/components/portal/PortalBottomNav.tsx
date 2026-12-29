'use client';
import Link from 'next/link';
// Mobile bottom tab bar (<768px): Home + the first destinations, plus a "More" tab that opens a full
// nav drawer with the complete tree.
//
// The drawer MUST carry the Settings groups too. The desktop pattern puts them in a second pane, and
// both nav columns are `display:none` under 768px — so until this was wired, tapping Settings on a phone
// landed on Profile and the other eleven settings surfaces could only be reached by typing a URL. A
// two-pane pattern has to design its narrow branch or the pattern deletes function.
import { useState } from 'react';
import { usePathname } from 'next/navigation';
import type { NavGroup, NavItem, PaneId, SettingsGroup } from './nav';
import { MenuIcon, XIcon } from '../shared/Icons';

function DrawerItem({ item, active, onGo }: { item: NavItem; active: boolean; onGo: () => void }) {
  if (item.disabledReason) return (
    <span role="link" className="nav-item nav-item-blocked home-unavailable" aria-disabled="true"
      title={item.disabledReason} aria-description={item.disabledReason}>
      <item.Icon size={18} />
      <span className="nav-item-label">{item.label}</span>
    </span>
  );
  return (
    <Link
      href={item.href}
      prefetch={false}
      className={`nav-item${active ? ' active' : ''}${item.status === 'soon' ? ' soon' : ''}`}
      aria-current={active ? 'page' : undefined}
      onClick={onGo}
    >
      <item.Icon size={18} />
      <span className="nav-item-label">{item.label}</span>
      {item.badge ? <span className="nav-item-badge" aria-label={`${item.badge} new`}>{item.badge}</span> : null}
      {item.status === 'soon' && <span className="nav-item-soon">soon</span>}
    </Link>
  );
}

export function PortalBottomNav({
  groups, tabs, panes, workspaceName,
}: {
  groups: NavGroup[];
  tabs: NavItem[];
  /** Every pane this workspace can show. The drawer lists them ALL, one after another — there is no
   *  second column on a phone, so a pane that is not in the drawer is a surface with no way in. */
  panes?: Partial<Record<PaneId, SettingsGroup[]>>;
  workspaceName?: string;
}) {
  const pathname = usePathname();
  const [drawer, setDrawer] = useState(false);

  return (
    <>
      <nav className="portal-bottomnav" aria-label="Portal navigation">
        {tabs.map((item) => {
          const active = pathname === item.href;
          if (item.disabledReason) return (
            <span key={item.id} role="link" className="bottomnav-tab home-unavailable" aria-disabled="true"
              title={item.disabledReason} aria-description={item.disabledReason}>
              <item.Icon size={22} />
              <span>{item.label}</span>
            </span>
          );
          return (
            <Link key={item.id} href={item.href} prefetch={false} className={`bottomnav-tab${active ? ' active' : ''}`} aria-current={active ? 'page' : undefined}>
              <item.Icon size={22} />
              <span>{item.label}</span>
              {item.badge ? <span className="bottomnav-badge" aria-label={`${item.badge} unread`}>{item.badge}</span> : null}
            </Link>
          );
        })}
        <button type="button" className="bottomnav-tab" aria-label="More" onClick={() => setDrawer(true)}>
          <MenuIcon size={22} />
          <span>More</span>
        </button>
      </nav>

      {drawer && (
        <div className="nav-drawer" role="dialog" aria-modal="true" aria-label="Portal navigation">
          <div className="nav-drawer-head">
            <span>Your portal</span>
            <button type="button" aria-label="Close" onClick={() => setDrawer(false)}><XIcon size={20} /></button>
          </div>
          {groups.map((g, i) => (
            <div className="nav-group" key={g.id ?? g.heading ?? `g${i}`}>
              {/* In the drawer every area is simply open: there is no second pane to defer to, and a
                  collapsed section inside a sheet you already opened is a second door for nothing. */}
              {g.heading && <div className="nav-group-heading">{g.heading}</div>}
              {g.items.map((item) => (
                <DrawerItem key={item.id} item={item} active={pathname === item.href} onGo={() => setDrawer(false)} />
              ))}
            </div>
          ))}
          {(['stewardship', 'settings', 'security', 'connected', 'developer'] as const).map((paneId) => {
            const pane = panes?.[paneId] ?? [];
            if (!pane.length) return null;
            return (
              <div key={paneId}>
                <div className="nav-group region-start">
                  <div className="nav-group-heading">
                    {paneId === 'stewardship' ? 'Stewardship' : paneId === 'security' ? 'Security' : paneId === 'connected' ? 'Connected' : paneId === 'developer' ? 'Developer tools' : 'Settings'}
                    {paneId !== 'security' && paneId !== 'connected' && paneId !== 'developer' && workspaceName ? ` · ${workspaceName}` : ''}
                  </div>
                </div>
                {pane.map((g) => (
                  <div className="nav-group" key={g.heading}>
                    <div className="nav-group-heading">{g.heading}</div>
                    {g.items.map((item) => (
                      <DrawerItem key={item.id} item={item} active={pathname === item.href} onGo={() => setDrawer(false)} />
                    ))}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
