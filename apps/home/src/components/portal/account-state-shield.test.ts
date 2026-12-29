import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../context/session', () => ({ useSession: () => session.current }));
import { AccountStateLine, AccountStateShield, accountStateOf } from './AccountStateShield';

const AGENT = '0x1111111111111111111111111111111111111111';
describe('the account shield', () => {
  it.each([
    [{ reserved: true, agentDeployed: false, agentName: null }, 'counterfactual', 'Not deployed yet'],
    [{ agentDeployed: true, agentName: null }, 'deployed', 'Deployed.'],
    [{ agentDeployed: true, agentName: 'ruth.me' }, 'named', 'Deployed and named'],
  ] as const)('%o shows %s', (s, state, words) => {
    session.current = { ...s, agentAddress: AGENT };
    expect(renderToStaticMarkup(createElement(AccountStateShield))).toContain(`data-state="${state}"`);
    expect(renderToStaticMarkup(createElement(AccountStateLine))).toContain(words);
  });
  it('never says named for an account that is not deployed', () => {
    expect(accountStateOf({ agentDeployed: false, agentName: 'ruth.me' })).toBe('counterfactual');
  });
  it('shows nothing before the account is known', () => {
    session.current = { agentDeployed: false, agentName: null, agentAddress: null };
    expect(renderToStaticMarkup(createElement(AccountStateShield))).toBe('');
  });
});
