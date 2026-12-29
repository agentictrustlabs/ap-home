'use client';
// Persistent topbar: brand (shield + name, links home) + the workspace switcher (spec 315 —
// person / org / app, scopes the left nav) + the identity chip (who am I) on the right.
import type { Ref } from 'react';
import { BASIS_CAPTION } from '@agenticprimitives/ontology/participant-vocabulary';
import { useSession } from '../../context/session';
import { unavailableReason } from './person-availability';
import { WorkspaceTrigger } from './WorkspaceTrigger';
import { BrandShield } from '../shared/BrandShield';
import { IdentityChip } from './IdentityChip';
import { AccountStateShield } from './AccountStateShield';
import { AgentSwitcher } from './AgentSwitcher';
import { WorkspaceAction } from './WorkspaceAction';
import { BellIcon, ChatIcon, UserIcon } from '../shared/Icons';
import { AlertBell } from './AlertBell';

// On a phone the bar carries FOUR things and no more: the shield (home), the workspace you stand in, Ask,
// and the identity chip whose menu holds Sign out (on every width — top right, beside Ask). The brand name and
// the workspace action are desktop furniture — with them, the Ask button was the thing squeezed off a 390px screen (`.portal-topbar-*` rules
// in globals.css).
export function PortalTopbar({ brandName, askOpen, onToggleAsk, askToggleRef, menuOpen, onMenuOpenChange }: { brandName: string; askOpen?: boolean; onToggleAsk?: () => void; askToggleRef?: Ref<HTMLButtonElement>; menuOpen?: boolean; onMenuOpenChange?: (open: boolean) => void }) {
  const { reserved, personName } = useSession();
  const askActive = !!askOpen && !!onToggleAsk;
  const askDisabled = !!reserved && !onToggleAsk;
  return (
    <header className="portal-topbar" role="banner">
      <div className="portal-topbar-l">
        <a className="portal-brand" href="/" aria-label={`${brandName} — your portal`}>
          <BrandShield size={26} />
          <span className="portal-brand-name">{brandName}</span>
        </a>
        {reserved ? (
          <div style={{ marginInline: '.35rem', minWidth: 0 }}>
            <WorkspaceTrigger
              disabled aria-disabled="true" title={unavailableReason} className="home-unavailable"
              icon={<UserIcon size={17} />} label={personName ?? 'You'} caption={BASIS_CAPTION.self}
            />
          </div>
        ) : <AgentSwitcher />}
        {/* Primary action for the selected workspace: person → Add organization; org → Invite member. */}
        <span className="portal-topbar-action">{!reserved && <WorkspaceAction />}</span>
      </div>
      <div className="portal-topbar-r">
        {/* B6a — what is waiting on me, on every page (signatures, decisions, answers, invitations). */}
        {reserved ? (
          <div className="alert-bell">
            <button
              type="button" className="alert-bell__btn home-unavailable" data-testid="alert-bell"
              disabled aria-disabled="true" aria-label="Waiting on you" title={unavailableReason}
            >
              <BellIcon size={16} />
            </button>
          </div>
        ) : <AlertBell />}
        {/* Ask the realm you are standing in — the addressee follows the switcher, never a second picker. */}
        {(reserved || onToggleAsk) && (
          <button
            ref={askToggleRef} type="button" className={`portal-ask-btn${askDisabled ? ' home-unavailable' : askActive ? ' on' : ''}`} data-testid="ask-toggle"
            aria-label="Ask this agent" aria-pressed={askActive} title={askDisabled ? 'Open Home directly to ask your agent.' : 'Ask this agent'}
            aria-haspopup={reserved ? 'dialog' : undefined} aria-controls={reserved && askActive ? 'person-ask' : undefined}
            disabled={askDisabled} aria-disabled={askDisabled} onClick={onToggleAsk}
          >
            {/* LABELLED, like the workspace action beside it. A bare glyph in a circle asks the person to
                guess, and this control is the one place they can talk to the agent — it says what it is. */}
            <ChatIcon size={15} />
            <span>Ask</span>
          </button>
        )}
        {/* The person's menu ('connect') — top right beside Ask; the two never stand open together. */}
        <IdentityChip {...(menuOpen !== undefined ? { open: menuOpen } : {})} {...(onMenuOpenChange ? { onOpenChange: onMenuOpenChange } : {})} />
        <AccountStateShield />
      </div>
    </header>
  );
}
