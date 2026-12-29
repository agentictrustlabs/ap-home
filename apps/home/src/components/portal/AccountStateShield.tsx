'use client';
// THE STATE OF THE PERSON'S ACCOUNT, beside their menu: reserved (counterfactual, ERC-6492), deployed, or named.
// Read from the session, never asked of the chain again. The shapes differ as well as the colours, and the menu says
// the same in words for a touch screen, where a tooltip cannot be read.
import { useSession } from '../../context/session';

export type AccountState = 'counterfactual' | 'deployed' | 'named';

/** A name is set by the account's own transaction, so without a deployed account the state is never `named`. */
export function accountStateOf(s: { reserved?: boolean; agentDeployed: boolean; agentName: string | null }): AccountState {
  if (s.reserved || !s.agentDeployed) return 'counterfactual';
  return s.agentName ? 'named' : 'deployed';
}

export const ACCOUNT_STATE_TEXT: Record<AccountState, { label: string; detail: string }> = {
  counterfactual: { label: 'Not deployed yet', detail: 'Your address is reserved. The account is created on the network when you first need it.' },
  deployed: { label: 'Deployed', detail: 'Your account is on the network. It has no public name.' },
  named: { label: 'Deployed and named', detail: 'Your account is on the network and has a public name.' },
};

export function AccountStateShield({ size = 22 }: { size?: number }) {
  const { reserved, agentDeployed, agentName, agentAddress } = useSession();
  if (!agentAddress) return null;
  const state = accountStateOf({ reserved: !!reserved, agentDeployed, agentName });
  const text = ACCOUNT_STATE_TEXT[state];
  const said = `Account: ${text.label}. ${text.detail}`;
  return (
    <span className={`account-shield account-shield--${state}`} data-testid="account-state" data-state={state} role="img" aria-label={said} title={said}>
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}>
        <path className="account-shield__body" d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
        {state === 'named' && <path className="account-shield__mark" d="m8.5 12 2.5 2.5 4.5-5" />}
      </svg>
    </span>
  );
}

/** The same in words, inside the menu. */
export function AccountStateLine() {
  const { reserved, agentDeployed, agentName, agentAddress } = useSession();
  if (!agentAddress) return null;
  const text = ACCOUNT_STATE_TEXT[accountStateOf({ reserved: !!reserved, agentDeployed, agentName })];
  return <p className="account-state-line"><strong>{text.label}.</strong> {text.detail}</p>;
}
