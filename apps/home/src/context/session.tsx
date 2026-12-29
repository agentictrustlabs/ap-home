'use client';
// Session context for the portal shell. Holds the signed-in agent session + profile,
// restores it on load, and handles the Google OIDC `?code` return. Extracted verbatim
// from the old monolithic App.tsx (same SESSION_KEY, same fetchProfile validation) so
// every portal route shares one session via useSession().
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { AUD, cacheConnectionCustodian, fetchProfile, type BasicProfile, declareEstate, listManagedAgents } from '../connect-client';
import type { ReservedSession } from '../home/private-sign-in';
import { loadReservedImpactProfile, loadImpactProfile, isProfilePhoto, type ImpactContactProfile } from '../profile-store';
import { setPersonAvatar } from '../lib/avatar-store';
import { exchangeCode } from '../server-client';
import { estateCredentialsBegun, finishEstateCredentials, requestEstateCredentials } from '../home/estate-credentials-client';
import { nameLabel, parseAgentSubdomain } from '../lib/domain';
import { setSsoCookie, readSsoCookie, clearSsoCookie } from '../lib/sso-cookie';
import { isAllowedRelyingOrigin } from '../lib/oidc-clients';

export interface Session {
  token: string;
  via: string; // 'wallet' | 'passkey' | 'Google'
  fresh: boolean; // just created (welcome) vs reconnected (welcome back)
}

export type SessionPhase = 'restoring' | 'anon' | 'authed';

interface SessionCtx {
  /** A cookie-bound session has no bearer and cannot enter a bearer-only operation. */
  reserved?: ReservedSession;
  phase: SessionPhase;
  session: Session | null;
  profile: BasicProfile | null;
  /** The agent's address, derived from `profile.agent` (CAIP-10 tail). */
  agentAddress: Address | null;
  agentName: string | null;
  /** The person's PROFILE name ("Rich Pedersen") from their own vault profile (first + last), when they
   *  have given one — the header and the foot of the nav lead with it and fall back to the handle.
   *  Best-effort and private: read over the person's own session, never published; null when the vault
   *  key or interactions plane is not yet active (the handle carries the header until it is). */
  personName: string | null;
  /** spec 257 Phase 1.5 — is the SA deployed on-chain? Distinguishes a counterfactual fresh-Google
   *  SA (false → secure-home) from a deployed-but-nameless deferred home (true → portal). */
  agentDeployed: boolean;
  /** Vault setup and the existing interactions grant refresh have finished for this session. */
  credentialCheckReady: boolean;
  /** A new person's vault is still being set up beside this session: nothing reads or writes it yet. */
  settingUp: boolean;
  /** In-memory only. Never serialize the sign-in address into a session or SSO cookie. */
  signInEmail?: string;
  /** A Google return / link notice to surface in the UI (auto-cleared on dismiss). */
  notice: string | null;
  clearNotice(): void;
  openSession(token: string, via: string, fresh: boolean, email?: string): Promise<BasicProfile | null>;
  signOut(): void;
  /** Re-read `/me/profile`; resolves to what was read (null when it could not be read). */
  refreshProfile(): Promise<BasicProfile | null>;
  /** The reserved editor can reuse its confirmed read or save for the header. */
  refreshPersonName(confirmed?: ImpactContactProfile | null): Promise<void>;
}

// Spec 311 — the authority deployment epoch. Mirrors @agenticprimitives/connect-client's
// checkDeploymentEpoch, inlined here because the HOME is not a relying app and must not pull the
// relying-client package into its Vercel build. A stored session's id_token `sub` carries the
// person's OLD-factory SA after a full-reset redeploy; dropping it forces a re-onboard onto the
// correct new-factory identity. `undefined` current epoch does NOT gate (only invalidate when knowable).
import { DEPLOYMENT_EPOCH } from '../lib/chain';
import { partnerReviewRequest } from '../lib/partner-review';
import { restoreSavedSession, shouldRestoreFromUrl } from './session-restore';
import { ensurePlaybook } from '../home/ensure-playbook';
import { activateInteractionsIfNeeded, activateVaultIfNeeded, flushPendingPlaneGrants, personPlanesComing, personPlanesInPlace, moveStewardedAgents, refreshStewardedGrantCoverage, resolveVia, signHashFor } from '../home/onboarding';
import { isDemoCustodyHome } from '../lib/persona-custody';
import { isPricedTld } from '../lib/naming-price';
import { namesRoot } from '../lib/rooted-naming';
import { OWNER_CHOOSES_HOME_ROUTE, PRIVATE_HOME_CREDENTIALS } from '../lib/home-routing';
import { ESTATE_NAME, NEW_PERSON_TLD } from '../lib/domain';
import { readLocalHomeSession, SESSION_STORAGE_KEY } from '../lib/home-session';
export const SESSION_KEY = SESSION_STORAGE_KEY;
/** Spec 425 — the session a person LEFT when they entered as another name of theirs (`AgentSwitcher.enterAs`).
 *  It belongs to that person's connection and to nothing after it: a disconnect drops it, and a fresh connect
 *  drops it, or the next person to connect in this browser finds "Return to your home" restoring someone else. */
export const ACTING_AS_RETURN_KEY = 'agenticprimitives:acting-as-return';
export function forgetActingAsReturn(): void {
  try { localStorage.removeItem(ACTING_AS_RETURN_KEY); } catch { /* storage blocked */ }
}
const Ctx = createContext<SessionCtx | null>(null);

/** Tell the browser's FedCM login-status API the user's IdP state (Chrome-only; feature-detected). With
 *  `logged-in`, FedCM will call `/fedcm/accounts`; with `logged-out` it shows the `login_url` affordance
 *  instead of erroring. Without this signal FedCM treats the IdP state as `unknown` and an accounts 401
 *  surfaces as an error (spec 264 Phase 1b). */
export function setFedcmLoginStatus(status: 'logged-in' | 'logged-out'): void {
  try {
    (navigator as unknown as { login?: { setStatus?: (s: string) => void } }).login?.setStatus?.(status);
  } catch {
    /* not supported — fine */
  }
}

function shouldRestore(): boolean {
  try {
    return shouldRestoreFromUrl(
      window.location.href,
      !!readLocalHomeSession(),
      !!readSsoCookie(),
    );
  } catch {
    return false;
  }
}

function hasGoogleReturn(): boolean {
  try {
    const u = new URL(window.location.href);
    return u.searchParams.has('code') || u.searchParams.has('connect_status');
  } catch {
    return false;
  }
}

/** Relying-app `#session=` handoff (demo personas / SIWE) — treat like restore so pages that require
 *  a Home session (e.g. /enable-messaging) wait instead of flashing "Sign in first". */
export function hasSessionHandoff(): boolean {
  try {
    return !!new URLSearchParams(window.location.hash.replace(/^#/, '')).get('session');
  } catch {
    return false;
  }
}

// Mounted only after the broker verified the cookie. No bearer restoration,
// onboarding, third-party approvals or deployment side effects in this mode.
export function ReservedSessionProvider({ reserved, signOut, children }: {
  reserved: ReservedSession; signOut(): void; children: React.ReactNode;
}) {
  const [personName, setPersonName] = useState<string | null>(null);
  const generation = useRef(0);
  const refreshPersonName = useCallback(async (confirmed?: ImpactContactProfile | null) => {
    const current = ++generation.current;
    let contact = confirmed;
    if (confirmed === undefined) {
      try {
        const { ensurePersonProfile, personProfileEnabled } = await import('../home/person-interactions');
        if (current !== generation.current) return;
        // Only a direct Home visit may restore access for the owner's name here.
        const direct = window.location.href === window.location.origin + '/';
        if (await (direct ? ensurePersonProfile(reserved) : personProfileEnabled(reserved.agent))) {
          contact = (await loadReservedImpactProfile(reserved.agent)).profile.contact;
        }
      } catch { /* The name is optional. Never fall back to a different record. */ }
    }
    const name = [contact?.firstName, contact?.lastName].map(s => s?.trim()).filter(Boolean).join(' ');
    if (current === generation.current) setPersonName(name || null);
  }, [reserved]);
  useEffect(() => {
    // Direct Profile loads have an authoritative editor read already in flight.
    if (window.location.pathname !== '/profile') void refreshPersonName();
    return () => { ++generation.current; };
  }, [refreshPersonName]);
  return <Ctx.Provider value={{
    phase: 'authed', reserved, session: null, profile: null, agentAddress: reserved.agent,
    agentName: null, agentDeployed: false, personName, credentialCheckReady: false, settingUp: false,
    notice: null, clearNotice() {}, signOut, refreshPersonName, refreshProfile: async () => null,
    openSession: async () => { throw Error('sign_out_before_switching_sessions'); },
  }}>{children}</Ctx.Provider>;
}

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [emailHint, setEmailHint] = useState<{ session: Session; address: string } | null>(null);
  const [preparedSession, setPreparedSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<BasicProfile | null>(null);
  const [personName, setPersonName] = useState<string | null>(null);
  // 'restoring' while we validate a stored session, finish a Google ?code exchange, or consume `#session=`.
  const [phase, setPhase] = useState<SessionPhase>(() => {
    if (typeof window === 'undefined') return 'restoring';
    return shouldRestore() || hasGoogleReturn() || hasSessionHandoff() ? 'restoring' : 'anon';
  });
  const [notice, setNotice] = useState<string | null>(null);
  const ran = useRef(false);
  useEffect(() => {
    const left = (event: StorageEvent) => {
      if (event.key === SESSION_KEY && event.oldValue && !event.newValue) window.location.replace('/');
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('storage', left);
    window.addEventListener('pageshow', restored);
    return () => { window.removeEventListener('storage', left); window.removeEventListener('pageshow', restored); };
  }, []);

  const openSession = useCallback(async (token: string, via: string, fresh: boolean, email?: string): Promise<BasicProfile | null> => {
    // A FRESH connect is a person arriving, and they arrive as themselves: whatever name the previous
    // connection in this browser was acting as is not theirs to return to.
    if (fresh) forgetActingAsReturn();
    const next = { token, via, fresh };
    setEmailHint(via === 'email' && email ? { session: next, address: email } : null);
    setSession(next);
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ token, via, deploymentEpoch: DEPLOYMENT_EPOCH })); // survive refresh (this origin)
    } catch {
      /* storage blocked (private mode) — session just won't persist */
    }
    setSsoCookie(token, via); // share across *.impact-agent.me (parent-domain SSO)
    setFedcmLoginStatus('logged-in'); // FedCM may now call /fedcm/accounts (spec 264)
    const p = await fetchProfile(token);
    setProfile(p);
    setPhase('authed');
    // spec 321 W0 — a KMS/social custody session caches its C_sub (public on-chain address) so a
    // LATER passkey-session org create on this browser can mirror it onto the org. Fire-and-forget.
    if (p?.agent) {
      const addr = p.agent.split(':').pop() as Address;
      void cacheConnectionCustodian(addr, via, token);
    }
    // Remember how THIS browser last opened this home, so the welcome-back sign-in leads with the
    // same method (local convenience only — the PUBLIC pre-select stays the opt-in spec-280 record).
    try {
      if (p?.name) localStorage.setItem(`ap-last-via:${nameLabel(p.name)}`, via.toLowerCase());
    } catch { /* storage blocked */ }
    return p;
  }, []);

  const signOut = useCallback(() => {
    setEmailHint(null);
    // Full SSO teardown is `/logout`: it clears this origin AND front-channel-notifies
    // registered relying apps (Commons keeps its own cookie). In-place clear left those
    // apps signed in.
    //
    // RETURN TO THE ROOT, never to the page we were on. The workspace is derived from the URL (spec 315), so
    // returning to `/service/<agent>/activities` after a disconnect left the NEXT person to connect scoped to an
    // agent the previous one stewarded — the switcher showed that agent, and every read at it was refused or,
    // worse, answered. A person connecting into the Home starts at their own agent.
    forgetActingAsReturn();
    window.location.assign(`/logout?return=${encodeURIComponent(`${window.location.origin}/`)}`);
  }, []);

  const refreshProfile = useCallback(async (): Promise<BasicProfile | null> => {
    if (!session) return null;
    const p = await fetchProfile(session.token);
    setProfile(p);
    return p;
  }, [session]);

  // The profile name is a vault read (private tier); a home whose vault key or interactions plane is
  // not active yet simply has none — the handle leads until then. Never an error the shell surfaces.
  const addrOf = (p: BasicProfile | null) => (p?.agent ? (p.agent.split(':').pop() as Address) : null);
  const readPersonName = useCallback(async (p: BasicProfile | null) => {
    const addr = addrOf(p);
    if (!addr || !p?.deployed) { setPersonName(null); return; }
    try {
      const stored = await loadImpactProfile(addr);
      const c = stored.contact ?? {};
      const full = [c.firstName, c.lastName].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');
      setPersonName(full || null);
      // The photo rides the same read: the vault holds it, the page's avatars draw from this cached copy — so one
      // set or removed on another device shows here. A failed read (below) leaves the cache as it was.
      setPersonAvatar(addr, isProfilePhoto(c.photo) ? c.photo : null);
    } catch {
      setPersonName(null);
    }
  }, []);
  const refreshPersonName = useCallback(async () => { await readPersonName(profile); }, [profile, readPersonName]);
  useEffect(() => {
    if (phase !== 'authed') return;
    const coming = session && personPlanesComing(session.token);
    void (coming ? coming.then(() => readPersonName(profile)) : readPersonName(profile));
  }, [phase, profile, session, readPersonName]);
  // Spec 354 §3 self-heal — a deployed person agent with no playbook gets the estate's default, once per session.
  useEffect(() => {
    setPreparedSession(null);
    const addr = profile?.agent ? (profile.agent.split(':').pop() ?? '') : '';
    if (phase !== 'authed' || !session?.token || !profile?.deployed || !/^0x[0-9a-fA-F]{40}$/.test(addr)) return;
    void ensurePlaybook(addr, session.token);
    // Spec 412 W5 — the interactions plane's SESSION LEAF (12 h by issue) is re-issued here when the DO reports it
    // expired: without it the agent cannot sign as the person. Once per session; silent for KMS / demo custody, one
    // prompt for a device credential; best-effort and said (the plane keeps serving reads without a live leaf).
    const via = resolveVia((profile as { credential?: string } | null)?.credential, session.via);
    // A sign-up's plane wires (approved inside its deploy) are stored with this, its first session, BEFORE the refresh
    // looks — so the refresh finds the grant and asks for nothing.
    // An agent made a moment ago by onboarding, with both planes put in place there: nothing to read back.
    // One whose planes are still being put in place there: that setup is waited for, never made a second time beside it.
    // Only when it says a plane is missing do the checks below run, and they repair it.
    const inPlace = Promise.resolve(personPlanesComing(session.token) ?? personPlanesInPlace(session.token)).catch(() => false);
    const interactionsReady = inPlace.then((done) => done ? undefined : flushPendingPlaneGrants(addr as Address, session.token).catch(() => undefined)
      .then(() => activateInteractionsIfNeeded(addr as Address, via, { token: session.token }))
      .then((r) => { if (r && !r.ok) console.warn('[interactions] leaf/grant refresh skipped:', r.error); }).catch(() => undefined));
    // Spec 448 §0 / §D — the organizations this person stewards get the same coverage check, so a grant missing a scope
    // the Home now issues (the steward-managed families) is re-issued before the organization's pages read anything.
    // PROMPTLESS custody only (KMS / social / demo persona): nobody is surprised by a prompt on a page load. A passkey or
    // wallet steward is offered the re-issue by the organization page that is refused (`GrantScopeOfferHost`).
    void (async () => {
      const promptless = ['google', 'youversion', 'email', 'phone'].includes(via) || (await isDemoCustodyHome(session.token).catch(() => false));
      await inPlace; // her agents are listed from her vault
      const r = await refreshStewardedGrantCoverage({ token: session.token, via, promptless, list: (t) => listManagedAgents(t, 'any') });
      for (const f of r.failed) console.warn(`[interactions] ${f.agent}: grant coverage not refreshed:`, f.error);
      const m = await moveStewardedAgents({ token: session.token, via, promptless, person: addr as Address, list: (t) => listManagedAgents(t, 'any') });
      for (const f of m.failed) console.warn(`[contracts] ${f.agent}: not updated to the current contracts yet:`, f.error);
    })().catch(() => undefined);
    // Legacy routing only. Spec 470 keeps the choice independent of login, repair and recovery.
    // WHOSE ESTATE THIS AGENT IS ON, said on chain (`atl:estate` = this Home's estate agent name). Every
    // estate on the chain shares the name registry, so without it a relying app handed this person's name
    // cannot tell which Home custodies them — and a wrong guess mints a second identity for the same
    // credential rather than failing. Declared here, not only at onboarding, so the people who were
    // enrolled before this existed are covered on their next visit; idempotent on chain, so a settled
    // agent costs one read. PROMPTLESS CUSTODY ONLY, the same rule the birthright below follows: a
    // passkey or wallet home is not surprised by a signature prompt on a page load — it declares at its
    // next deliberate ceremony instead.
    void (async () => {
      if (OWNER_CHOOSES_HOME_ROUTE || !ESTATE_NAME) return;
      const memo = `ap-estate-declared:${addr.toLowerCase()}:${ESTATE_NAME}`;
      try { if (localStorage.getItem(memo) === '1') return; } catch { /* storage blocked */ }
      const promptless = ['google', 'youversion', 'email', 'phone'].includes(via) || (await isDemoCustodyHome(session.token).catch(() => false));
      if (!promptless) return;
      const sign = await signHashFor(via, addr as Address, { token: session.token });
      const r = await declareEstate(addr as Address, ESTATE_NAME, sign);
      if (r.ok) { try { localStorage.setItem(memo, '1'); } catch { /* storage blocked */ } }
      else console.warn('[estate] not declared on chain (readers cannot tell which home this person is on):', r.error);
    })().catch((e) => console.warn('[estate] declaration skipped:', e));
    // THE PERSON'S VAULT KEY, bound before anything writes to her vault. Onboarding binds it when this Home creates her
    // agent; a person who ARRIVES — a relying app's one-click handoff (#session=), a demo sign-in, a Home made elsewhere —
    // never ran onboarding here, so her first vault write (the treasury link below) failed closed with
    // vault_key_unauthorized (found on fr-estate-8: Grace's treasury deployed, its link was refused). Promptless custody
    // only, like the rest of this block; idempotent (is-bound first), so a settled person costs one read.
    const vaultReady = inPlace.then(async (done) => {
      if (done) return true;
      const promptless = ['google', 'youversion', 'email', 'phone'].includes(via) || (await isDemoCustodyHome(session.token).catch(() => false));
      if (!promptless) return true;
      const bound = await activateVaultIfNeeded(addr as Address, via, { token: session.token });
      if (!bound.ok) console.warn('[vault] key not activated (activate it later from Security):', bound.error);
      return bound.ok;
    }).catch((e) => { console.warn('[vault] key not activated:', e); return false; });
    // Do not race a new agent's vault key or assume an email login proves
    // issuer standing. The credential endpoint still enforces custody and consent.
    let active = true;
    const cancel = () => { active = false; };
    // A linked email can grant sign-in only. After activation settles, even
    // a failed key bind must let the endpoint ask for custody confirmation.
    // Ring 0 spec 466 L7: the estate's part of an issuance (custody at a final head, approval, evidence, signature)
    // does not touch her vault, so it is begun NOW, beside the vault's setup, by the same request. For a new person
    // the runtime answers that her vault is not ready (as it must: nothing can be kept yet) and leaves the estate's
    // part running; the request below, made once the vault is ready, goes on from it. For a returning person whose
    // vault is ready this is already the whole request. The endpoint enforces custody and consent either way.
    // A NEW person's was already begun when her agent was made (home/onboarding.ts): it is not made twice, and the
    // request that keeps the credentials does not wait for it.
    const begun = estateCredentialsBegun(session.token);
    const early = PRIVATE_HOME_CREDENTIALS || begun ? null : requestEstateCredentials(session.token, 'connect', 0, true).catch(() => null);
    void Promise.all([vaultReady, interactionsReady]).then(async () => {
      if (!active) return;
      setPreparedSession(session);
      // Private return, recovery and repair still prepare the vault. None may
      // turn the absence of an early request into an automatic retry.
      if (PRIVATE_HOME_CREDENTIALS) return;
      // Ring 0 spec 465 §6.3: one request, right after sign-in, for the credentials this estate issues (Estate Member,
      // and Email Verified from the sign-in code's receipt, which is good for five minutes). Nothing for the person to
      // do, safe to repeat, and an estate that issues none answers that it does not. The Credentials page shows it.
      if (begun) { void finishEstateCredentials(session.token); return; }
      const first = await early;
      if (!active || first?.kind === 'ready' || first?.kind === 'off') return;
      void requestEstateCredentials(session.token, 'connect').catch(() => undefined);
    });
    // ap-town spec 431 D2 — every person has a treasury with 1,000 SHQ. Made here, once per agent per browser, only
    // when the ceremony is PROMPTLESS (KMS / social / demo custody): a passkey or wallet home is asked at its first
    // purchase instead of being surprised by a prompt. Only once names are purchased: on this chain, or — on a town rooted
    // at AP Commons — at the Commons desk, where a person's own APrim is paid from this treasury and an estate's payment
    // for them is made to it. (Rooted towns skipped this, so their people had no treasury at all: found by
    // verify-home-mcp-authority on fr-estate-6, "No treasury is chartered under you".)
    if (!isPricedTld(NEW_PERSON_TLD) && !namesRoot()) return cancel;
    const memo = `ap-treasury-birthright:${addr.toLowerCase()}`;
    let done = false;
    try { done = localStorage.getItem(memo) === '1'; } catch { /* storage blocked */ }
    if (done) return cancel;
    void (async () => {
      const promptless = ['google', 'youversion', 'email', 'phone'].includes(via) || (await isDemoCustodyHome(session.token).catch(() => false));
      if (!promptless) return;
      // The treasury's link is written to her vault: only once her vault key is bound.
      if (!(await vaultReady)) { console.warn('[treasury] birthright waits for the vault key'); return; }
      const sign = await signHashFor(via, addr as Address, { token: session.token });
      const { ensurePersonTreasury } = await import('../home/treasury-birthright');
      if (!active) return;
      const r = await ensurePersonTreasury({ person: addr as Address, via, token: session.token, signPerson: sign });
      if (r.ok) { try { localStorage.setItem(memo, '1'); } catch { /* storage blocked */ } }
      else console.warn('[treasury] birthright skipped:', r.error);
    })().catch((e) => console.warn('[treasury] birthright skipped:', e));
    return cancel;
  }, [phase, session, profile?.agent, profile?.deployed]);

  // On mount: handle a Google return (?code / connect_status), else restore a stored session.
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    void (async () => {
      const url = new URL(window.location.href);

      // One-click SIWE handoff (spec 247): a relying app (e.g. demo-jp) signed the operator
      // in with their key and opened us at `…/you#session=<token>`. Establish the session
      // straight from the fragment, then strip it so the token never lingers in history.
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
      const handoff = hashParams.get('session');
      if (handoff) {
        window.history.replaceState({}, '', url.pathname + url.search);
        try {
          const via = hashParams.get('via') || 'Wallet';
          await openSession(handoff, via, true);
          // An enroll (`client_id` / `delegate`) must stay here so RecognizedEnroll can
          // authorize that app as this home. Bouncing to `return` would drop the grant.
          const enrolling = url.searchParams.has('client_id') || url.searchParams.has('delegate');
          if (enrolling) {
            // Same key RecognizedEnroll uses. Without it, nameless site-login
            // force-chooses and wipes the session we just planted.
            const chooserKey = url.searchParams.get('state') || url.searchParams.get('code_challenge') || '';
            if (chooserKey) {
              try { sessionStorage.setItem(`ap_chooser:${chooserKey}`, '1'); } catch { /* blocked */ }
            }
          }
          // Bounce ONLY on a `return` the HANDOFF itself carried (in the fragment, next to the
          // session). A `?return=` search param belongs to the PAGE — ceremony pages like
          // /approve-messaging carry one so THEY can send the person back after signing, and
          // bouncing on it here unloads the ceremony before it ever runs.
          const ret = hashParams.get('return');
          if (!enrolling && ret && isAllowedRelyingOrigin(ret)) {
            window.location.replace(ret);
            return;
          }
        } catch {
          setPhase('anon');
        }
        return;
      }

      // Google bootstrap notice (the callback redirects back with a status, not a dead JSON page).
      const connectStatus = url.searchParams.get('connect_status');
      if (connectStatus) {
        const email = url.searchParams.get('email');
        const reason = url.searchParams.get('reason');
        if (connectStatus === 'linked') {
          setNotice(`✓ Google${email ? ` (${email})` : ''} is now linked — next time you can sign in with Google.`);
        } else if (connectStatus === 'link_failed') {
          setNotice(`Couldn't link Google: ${reason ?? 'please try again'}.`);
        } else {
          setNotice(
            `We recognized your Google account${email ? ` (${email})` : ''}, but no portal is linked to it yet. ` +
              `Create one with a passkey or wallet — or sign in and use "Link Google".`,
          );
        }
        for (const k of ['connect_status', 'via', 'email', 'reason']) url.searchParams.delete(k);
        window.history.replaceState({}, '', url.toString());
        setPhase('anon');
        return;
      }

      // Real OIDC return: ?code → exchange → session. `via` (default Google) names which IdP opened it —
      // both Google and YouVersion are KMS-custodied, so the credential label drives custody routing.
      const code = url.searchParams.get('code');
      if (code && !url.searchParams.has('delegate')) {
        const credVia = url.searchParams.get('via') === 'youversion' ? 'YouVersion' : 'Google';
        try {
          const token = await exchangeCode(code, AUD);
          const prof = await openSession(token, credVia, true);
          // Google is one-account-one-home: if it resolved to an EXISTING home that differs from
          // the name the member just asked for, tell them (their Google account is already bound).
          // A brand-new member (no home yet) keeps `pendingHomeName` for the secure-home step.
          if (prof?.name) {
            const pending = sessionStorage.getItem('pendingHomeName');
            const want = pending ? nameLabel(pending) : '';
            if (want && nameLabel(prof.name) !== want) {
              setNotice(
                `Your ${credVia} account already opens ${prof.name}. Signing in with ${credVia} always brings you ` +
                  `here — to set up a separate “${want}”, secure it with a passkey or wallet instead.`,
              );
            }
            try {
              sessionStorage.removeItem('pendingHomeName');
            } catch {
              /* ignore */
            }
          }
        } catch {
          setPhase('anon');
        } finally {
          url.searchParams.delete('code');
          url.searchParams.delete('state');
          url.searchParams.delete('via');
          window.history.replaceState({}, '', url.toString());
        }
        return;
      }

      // Restore a persisted session (validated against the broker; drop if expired/invalid).
      if (!shouldRestore()) {
        setPhase('anon');
        return;
      }
      try {
        // Prefer the per-origin localStorage session; else fall back to the parent-domain SSO
        // cookie (signed in once on another *.impact-agent.me origin).
        const local = readLocalHomeSession();
        const cookie = readSsoCookie();
        const review = partnerReviewRequest(url.search);
        const saved = await restoreSavedSession(local, cookie, DEPLOYMENT_EPOCH, fetchProfile,
          review ? profile => profile.agent.split(':').pop()?.toLowerCase() === review.member : undefined);
        if (!saved) {
          if (local && readLocalHomeSession()?.token === local.token) {
            try { localStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ }
          }
          if (cookie && readSsoCookie()?.token === cookie.token) clearSsoCookie();
          setPhase('anon');
          return;
        }
        const { token, via, profile: p, fromCookie } = saved;
        // A cookie session landing on a DIFFERENT home's subdomain must NOT impersonate that home
        // here — let them sign in as THIS subdomain's home (keep the cookie for its own home).
        if (fromCookie) {
          const sub = parseAgentSubdomain(window.location.hostname);
          if (sub && p.name && nameLabel(p.name) !== sub) {
            setPhase('anon');
            return;
          }
        }
        setSession({ token, via, fresh: false });
        setProfile(p);
        setPhase('authed');
        // spec 264 — a RESTORED session (returning user) must also (a) refresh the SSO cookie so an old
        // SameSite=Lax cookie is upgraded to SameSite=None (FedCM's cross-site accounts/assertion fetch
        // can't read a Lax cookie), and (b) signal `logged-in` to FedCM. Without this, a logged-in user
        // is invisible to FedCM and it shows the sign-in screen instead of the account chooser.
        setSsoCookie(token, via);
        setFedcmLoginStatus('logged-in');
        // spec 321 W0 — restored custody sessions also cache their C_sub (see openSession).
        if (p.agent) void cacheConnectionCustodian(p.agent.split(':').pop() as Address, via, token);
        if (fromCookie) {
          try {
            localStorage.setItem(SESSION_KEY, JSON.stringify({ token, via, deploymentEpoch: DEPLOYMENT_EPOCH })); // cache on this origin
          } catch {
            /* ignore */
          }
        }
      } catch {
        setPhase('anon');
      }
    })();
  }, [openSession]);

  const agentAddress = (profile?.agent ? (profile.agent.split(':').pop() as Address) : null) ?? null;
  const agentName = profile?.name ?? null;
  const agentDeployed = profile?.deployed ?? false;

  const value: SessionCtx = {
    phase,
    session,
    profile,
    agentAddress,
    agentName,
    agentDeployed,
    credentialCheckReady: !!session && preparedSession === session,
    settingUp: !!session && preparedSession !== session && agentDeployed && personPlanesComing(session.token) !== null,
    signInEmail: emailHint?.session === session ? emailHint.address : undefined,
    notice,
    clearNotice: () => setNotice(null),
    openSession,
    signOut,
    refreshProfile,
    personName,
    refreshPersonName,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useSession must be used within <SessionProvider>');
  return ctx;
}
