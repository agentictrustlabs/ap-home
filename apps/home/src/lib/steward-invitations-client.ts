// The Home's own calls to /connect/household-stewards (server/connect/household-stewards.ts) — the steward invitation
// for EVERY organization, team and service, with no relying app in between. The rules are the server's
// (src/lib/household-steward-invitation.ts); this file only signs what a steward signs and says what came back.
import type { Address } from '@agenticprimitives/types';
import { issueSiteDelegation, toWire, type DelegationWire } from './delegation';
import { revokeGrantedDelegation, type SignHash } from '../connect-client';
import type { InvitationView, Roster } from './household-steward-invitation';

const ROUTE = '/connect/household-stewards';
const headers = (token: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

/** A refusal from the route, with its code — the panel says it in the words of the agent it is about. */
export class StewardCallError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'StewardCallError'; }
}

async function call<T>(token: string, init: { method: 'GET'; query: string } | { method: 'POST'; body: unknown }): Promise<T> {
  const res = init.method === 'GET'
    ? await fetch(`${ROUTE}?${init.query}`, { headers: headers(token), signal: AbortSignal.timeout(30000) })
    : await fetch(ROUTE, { method: 'POST', headers: headers(token), body: JSON.stringify(init.body), signal: AbortSignal.timeout(30000) });
  const out = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string };
  if (!res.ok || !out.ok) throw new StewardCallError(out.code ?? `http_${res.status}`, out.error ?? `Home answered ${res.status}.`);
  return out as T;
}

/** Who stewards `org`, who was invited, and whose grant has lapsed — each steward re-verified on chain by the read. */
export const readStewards = (token: string, org: string): Promise<Roster> =>
  call<Roster>(token, { method: 'GET', query: `org=${org.toLowerCase()}` });

/** The invitations waiting for the signed-in person, across every agent. */
export const readMyStewardInvitations = async (token: string): Promise<InvitationView[]> =>
  (await call<{ invitations: InvitationView[] }>(token, { method: 'GET', query: 'mine=1' })).invitations;

/** A steward whose sign-in holds the agent's keys signs the agent's oversight grant TO the invitee and records the
 *  invitation. `sign` signs AS THE AGENT; it throws when this sign-in does not hold the agent's keys. */
export async function inviteSteward(input: { token: string; org: Address; invitee: Address; label?: string; sign: SignHash }): Promise<InvitationView> {
  const delegation = toWire(await issueSiteDelegation(input.org, input.invitee, input.sign));
  return (await call<{ invitation: InvitationView }>(input.token, { method: 'POST', body: { action: 'invite', org: input.org, invitee: input.invitee, ...(input.label ? { label: input.label } : {}), delegation } })).invitation;
}

export type VaultStanding = 'recorded' | 'not-recorded' | 'unreadable';
/** The invitee accepts, in their own Home. `vaultStanding` is what their OWN record says afterwards. */
export const acceptStewardInvitation = (token: string, org: string): Promise<{ relationship: string; vaultStanding: VaultStanding }> =>
  call(token, { method: 'POST', body: { action: 'accept', org: org.toLowerCase() } });

export const cancelStewardInvitation = (token: string, org: string, invitee: string): Promise<unknown> =>
  call(token, { method: 'POST', body: { action: 'cancel', org: org.toLowerCase(), invitee: invitee.toLowerCase() } });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * End another steward's grant: the AGENT revokes it on chain (its keys sign), then Home records what the chain says.
 * `revoke: false` skips the chain act for a grant that has already lapsed. The record step is retried briefly, because
 * the read that confirms the revoke can trail the transaction by a block or two.
 */
export async function endSteward(input: { token: string; org: Address; steward: Address; sign?: SignHash; revoke?: boolean; onStep?: (s: string) => void }): Promise<void> {
  if (input.revoke !== false) {
    if (!input.sign) throw new StewardCallError('no_signer', 'This sign-in cannot sign for the agent.');
    const { delegation } = await call<{ delegation: DelegationWire }>(input.token, { method: 'GET', query: `org=${input.org.toLowerCase()}&wireOf=${input.steward.toLowerCase()}` });
    input.onStep?.('Revoking the grant on chain…');
    const res = await revokeGrantedDelegation(delegation, input.sign);
    if (!res.ok) throw new StewardCallError('revoke_failed', res.error);
  }
  input.onStep?.('Recording it…');
  for (let attempt = 0; ; attempt++) {
    try {
      await call(input.token, { method: 'POST', body: { action: 'end', org: input.org, steward: input.steward } });
      return;
    } catch (e) {
      if (!(e instanceof StewardCallError) || e.code !== 'still_live' || attempt >= 5) throw e;
      await wait(2500);
    }
  }
}
