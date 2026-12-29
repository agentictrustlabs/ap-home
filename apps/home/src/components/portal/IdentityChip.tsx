'use client';
// Topbar identity chip → the USER MENU (spec 348 §4). Everything here is about the signed-in person and
// the deployment — Your profile, Security, Connected, Your apps, Network — not about the agent whose
// workspace is open. They used to sit in the left nav, which put "your passkeys" and "this workspace's
// records" in the same list under the same heading.
//
// Network is here rather than per-agent on purpose: it is ONE substrate for every agent, and a per-agent
// item for a non-per-agent fact invents a distinction that does not exist.
//
// Behaviour (outside-click + ESC dismiss, focus return) comes from the shared Popover; the panel keeps
// its own `.identity-popover` styling.
import { useSession } from '../../context/session';
import { AccountMenuLinks } from './AccountMenuLinks';
import { AccountStateLine } from './AccountStateShield';
import { AddressChip } from '../shared/AddressChip';
import { ChevronDownIcon } from '../shared/Icons';
import { Popover } from '../shared/ui';

/** The person's menu, top right. `open`/`onOpenChange` let the shell keep it and the Ask mutually exclusive: one
 *  panel at a time on the right edge. */
export function IdentityChip({ open, onOpenChange }: { open?: boolean; onOpenChange?: (open: boolean) => void } = {}) {
  const { agentName, agentAddress, personName, reserved, signOut } = useSession();
  const name = reserved ? personName : agentName;

  return (
    <div className="identity-chip-wrap">
      <Popover
        key={reserved ? 'reserved-' + agentAddress : agentAddress}
        role="menu"
        panelClassName="identity-popover"
        panelStyle={{ maxWidth: 'calc(100vw - 2rem)', maxHeight: 'calc(100dvh - var(--topbar-h) - 1rem)', overflowY: 'auto' }}
        {...(open !== undefined ? { open } : {})}
        {...(onOpenChange ? { onOpenChange } : {})}
        trigger={(p) => (
          <button type="button" className="identity-chip" {...p} aria-label={name ?? 'Your portal'}>
            {/* On a phone the chip is the initial alone; the name is in the menu it opens. */}
            <span className="identity-chip-initial" aria-hidden>{(name ?? 'Y').trim().charAt(0).toUpperCase()}</span>
            <span className="identity-chip-name">{name ?? 'Your portal'}</span>
            <ChevronDownIcon size={16} />
          </button>
        )}
      >
        <div className="identity-popover-name" style={{ overflowWrap: 'anywhere' }}>{name ?? '—'}</div>
        {agentAddress && <AddressChip address={agentAddress} size="sm" withName={!reserved} />}
        <AccountStateLine />
        {/* SIGN OUT SITS UNDER THE NAME, first. It used to be last, after every menu link — and in the
            sidebar-foot placement the menu opens UPWARD, so a long list pushed the one item people came
            for off the top. The way out of a session should never require scrolling to find. */}
        <button type="button" className="identity-popover-item danger" role="menuitem" data-testid="identity-signout" onClick={signOut}>
          Sign out
        </button>
        <div className="identity-popover-divider" />
        <AccountMenuLinks reserved={!!reserved} className="identity-popover-item" />
      </Popover>
    </div>
  );
}
