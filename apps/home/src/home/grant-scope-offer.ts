// THE OFFER A PASSKEY OR WALLET STEWARD SEES when an organization's storage grant predates a record scope the Home now
// issues (REVIEW2 HOME-integration B1, spec 448 §0). Key-service and demo-persona homes are re-issued silently at load
// (`refreshStewardedGrantCoverage`); a device credential is never prompted on a page load, so it is asked here, at the
// moment an organization page was refused, in plain words, with exactly what the signature adds.
//
// WHO IS OFFERED: a session whose OWN credential custodies the organization on chain (`/connect/custodies` — the Home's
// one custody test). Anyone else — a member, a steward by wire alone, a stranger — gets no offer: they could not sign the
// grant for the organization, and the refusal stands as it was.
// WHAT IS SIGNED IS WHAT IS SHOWN: the offer lists the scopes the grant would ADD (and any it would no longer carry), as
// the difference between the scopes this Home signs today and the ones the organization's stored grant reports. Before
// signing, that difference is read again; if it moved since it was shown, nothing is signed.
import type { Address } from '@agenticprimitives/types';
import { interactionsGrantResources } from '../lib/grant-coverage';
import { MCP_SERVER_ID } from '../lib/inbox-delivery';
import { reissueInteractionsGrantOnly, type Via } from './onboarding';
import type { ScopeRecoveryHandler } from '../lib/scope-recovery';

export interface ScopeOffer {
  org: Address;
  via: Via;
  /** The record scopes the re-issued grant adds. */
  adding: string[];
  /** Scopes the stored grant carries that this Home no longer signs (shown, so nothing is dropped unseen). */
  dropping: string[];
}

/** Credentials whose signature is a device prompt: the ones the silent load-time re-issue never asks. */
const DEVICE_PROMPT: readonly Via[] = ['passkey', 'wallet'];

async function coverage(org: Address): Promise<{ adding: string[]; dropping: string[] } | null> {
  const st = (await fetch(`/a2a/interactions/${org.toLowerCase()}/status`).then((r) => r.json()).catch(() => null)) as { granted?: boolean; recordScopes?: string[] } | null;
  const held = st?.granted && Array.isArray(st.recordScopes) && st.recordScopes.length ? st.recordScopes : null;
  if (!held) return null; // no grant, or one that does not say what it covers: not a scope gap this offer can name
  const issued = interactionsGrantResources(MCP_SERVER_ID);
  return { adding: issued.filter((r) => !held.includes(r)), dropping: held.filter((r) => !issued.includes(r)) };
}

/** Does this session's own credential control `account` on chain? Unanswered is no. */
export async function sessionCustodiesAccount(account: string, token: string): Promise<boolean> {
  const c = (await fetch('/connect/custodies', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ account }),
  }).then((r) => r.json()).catch(() => null)) as { ok?: boolean; custodies?: boolean } | null;
  return c?.custodies === true;
}

/** The offer for `org`, or null when there is none to make: a promptless home, a session that does not custody the
 *  organization, or a grant that is not missing a scope. */
export async function scopeReissueOffer(org: Address, session: { token: string; via: Via }): Promise<ScopeOffer | null> {
  if (!DEVICE_PROMPT.includes(session.via)) return null;
  const cov = await coverage(org);
  if (!cov?.adding.length) return null;
  if (!(await sessionCustodiesAccount(org, session.token))) return null;
  return { org, via: session.via, ...cov };
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Sign and store the re-issued grant (one signature), after checking the difference is still the one shown. */
export async function acceptScopeReissue(offer: ScopeOffer, token: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const now = await coverage(offer.org);
  if (!now || !sameSet(now.adding, offer.adding) || !sameSet(now.dropping, offer.dropping)) {
    return { ok: false, error: 'The organization’s permission changed since this was shown. Nothing was signed; open the page again to see what it needs now.' };
  }
  const r = await reissueInteractionsGrantOnly(offer.org, offer.via, { token });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** A record scope in words a steward can read: `vault:org.profile` → "org.profile". */
export const scopeLabel = (r: string): string => r.replace(/^vault:/, '');

/**
 * The handler the portal registers (`GrantScopeOfferHost`): for an organization whose grant refused a record, build the
 * offer; when there is one, `present` it and answer what the steward did — true only once she signed and the re-issued
 * grant was stored (the refused call is then tried again). No offer, or "Not now": false, and the refusal stands.
 */
export function makeScopeRecoveryHandler(deps: {
  session: () => { token: string; via: Via } | null;
  present: (offer: ScopeOffer) => Promise<boolean>;
}): ScopeRecoveryHandler {
  return async (org) => {
    const s = deps.session();
    if (!s?.token) return false;
    const offer = await scopeReissueOffer(org, s).catch(() => null);
    return offer ? deps.present(offer) : false;
  };
}
