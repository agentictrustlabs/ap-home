'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BadgeType, Display, JourneyAction, JourneyView } from '@ap-home/shared/federated-home';
import { ensureCsrfToken, resetCsrf } from '../../csrf';
import { ESTATE_NAME } from '../../lib/domain';
import { aprim } from '../../lib/estate-services';
import { btnPrimarySty, btnSty, errorText, inputSty, mutedText } from './theme';

const labels: Record<Display, string> = {
  valid: 'Verified now', suspended: 'Suspended', revoked: 'Revoked', unknown: 'Could not verify',
  none: 'No offer', declined: 'Declined', offered: 'Ready to review',
};

const unavailable = {
  holder_session_unavailable: 'Home couldn’t confirm your sign-in. If this continues, sign in again.',
  credential_vault_unavailable: 'Home couldn’t read your vault. Your Email Verified status is unknown.',
  holder_mailbox_unavailable: 'Home couldn’t check the mailbox connection.',
};
type Gate = keyof typeof unavailable | 'vault-key-required' | 'access-required' | 'disabled' | 'custody' | 'signed-out' | { canonicalHome: string };
type Props = {
  token: string;
  onConnect?: boolean;
  refreshAccess?: () => Promise<void>;
  grantMailbox?: () => Promise<unknown>;
  readSignInEmail?: () => Promise<string | undefined>;
  readSavedEmails?: () => Promise<string[]>;
  confirmCustody?: ReactNode;
  fixedMailbox?: { address: string; instructions: ReactNode; inbox: ReactNode };
  /** The .me name this person's agent already presents, when there is one. */
  ownedName?: string;
  /** Renders this Home's own name form for a person with no name. It calls back with the claimed name. */
  claimName?: (claimed: (name: string) => void, paid: (name: string) => void) => ReactNode;
  /**
   * The Credentials page on an estate that issues its own Estate Member (Ring 0 spec 465 D11): the page lays the
   * ceremony's parts out in its own cards. With a layout the Commons station is never asked for Estate Member, and the
   * name step does not wait on the federation's mailbox permission. Without one this component renders as it always has.
   */
  layout?: (parts: FederationParts) => ReactNode;
};

/** The federation ceremony, in parts, for a page that places them itself. */
export type FederationParts = {
  /** What the ceremony found; null while it is read or when it could not be. */
  view: JourneyView | null;
  busy: boolean;
  /** A name is being confirmed with the naming issuer right now. */
  working: boolean;
  /** False when this Home has no federation ceremony at all. */
  available: boolean;
  /** A condition that stops the whole ceremony (sign in again, vault access, another Home), with its own action. */
  notice: ReactNode;
  /** Reading, and problems that are not about one credential. */
  status: ReactNode;
  /** The federation's independent email check: its permission step, the code and the saved credential. */
  email: ReactNode;
  /** Choosing a name and getting Name Registered. */
  name: ReactNode;
  /** Reads the ceremony again. Labelled Refresh, as its messages call it. */
  refresh: ReactNode;
};

// Only the display projection comes back. No browser or telemetry persistence,
// query strings, general agent messages, sign-in flow, or automatic purchase.
async function request(token: string, action: JourneyAction | { action: 'grant-mailbox'; wire: unknown }): Promise<JourneyView | Gate> {
  const csrf = await ensureCsrfToken();
  const response = await fetch('/a2a/session/federated-credentials', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(action),
  });
  if (response.status === 404) return 'disabled';
  if (response.status === 401) return 'signed-out';
  if (response.status === 403) {
    const reason = (await response.json().catch(() => null))?.error;
    if (reason === 'custody_required') return 'custody';
    if (reason === 'csrf invalid') {
      resetCsrf();
      throw new RetryStatus();
    }
  }
  if (response.status === 503) {
    const reason = (await response.json().catch(() => null))?.error;
    if (reason === 'holder_session_unavailable' || reason === 'credential_vault_unavailable' ||
        reason === 'holder_mailbox_unavailable') return reason;
  }
  if (response.status === 409) {
    const error = await response.json().catch(() => null);
    if (error?.error === 'credential_vault_key_required') return 'vault-key-required';
    if (error?.error === 'credential_vault_grant_required') return 'access-required';
    if (error?.error === 'name_not_owned' && action.action === 'enrol') throw new NameNotOwned();
    if (error?.error === 'canonical_home_required' && typeof error.home === 'string') {
      const home = new URL(error.home);
      if (home.protocol === 'https:' && home.origin === error.home && !home.port &&
          /^[a-z0-9.-]+\.[a-z]{2,}$/.test(home.hostname) && home.origin !== location.origin)
        return { canonicalHome: home.origin };
    }
  }
  if (response.status === 409 && action.action === 'accept') throw new SaveNotReady();
  if (!response.ok) throw new Error('credential_action_failed');
  if (action.action === 'grant-mailbox') {
    if ((await response.json() as { granted?: boolean }).granted !== true) throw Error('mailbox_grant_refused');
    return request(token, {action:'status'});
  }
  return response.json() as Promise<JourneyView>;
}

export const readFederatedStanding = (token: string) => request(token, { action: 'status' });

class RetryStatus extends Error {}
/** Home could not verify the offer yet. The issuer's published status can trail a new credential. */
class SaveNotReady extends Error {}

// The same save, asked again for about 24 seconds: close together first, because the issuer's status is usually only
// a moment behind.
const SAVE_AGAIN_MS = [500, 1_000, 1_500, 2_000, 4_000, 6_000, 9_000] as const;
// Saving is idempotent, and nothing else is tried in its place.
async function saveOffer(token: string, type: BadgeType, current: () => boolean) {
  for (let retries = 0; ; retries++) {
    try { return await request(token, { action: 'accept', type }); }
    catch (failure) {
      if (!(failure instanceof SaveNotReady) || retries >= SAVE_AGAIN_MS.length) throw failure;
      await new Promise(resolve => setTimeout(resolve, SAVE_AGAIN_MS[retries]));
      if (!current()) throw failure;
    }
  }
}
/** AP Commons shows another owner, or no owner, for the name that was asked about. */
class NameNotOwned extends Error {}

// THE FIRST READ MAY BE BEGUN BEFORE THIS COMPONENT MOUNTS (Ring 0 spec 466 V2). The Credentials page of an estate
// that issues its own credentials mounts this ceremony only once the estate's answer is in, so the name card's read
// used to start after the estate's had finished. The page now begins it beside the estate's. It is the same request
// this component would make, for the same session; the component takes it when it mounts and nothing is asked twice.
// One use, one session, and only while it is recent: after that the component makes its own read as before.
const BEGUN_STATUS_MAX_AGE_MS = 15_000;
let begun: { token: string; at: number; read: Promise<JourneyView | Gate> } | null = null;
export function beginFederatedStatus(token: string): void {
  if (begun?.token === token && Date.now() - begun.at < BEGUN_STATUS_MAX_AGE_MS) return;
  const read = request(token, { action: 'status' });
  read.catch(() => undefined);   // judged by whoever takes it
  begun = { token, at: Date.now(), read };
}
function firstStatus(token: string): Promise<JourneyView | Gate> {
  const taken = begun;
  begun = null;
  return taken && taken.token === token && Date.now() - taken.at < BEGUN_STATUS_MAX_AGE_MS ? taken.read : request(token, { action: 'status' });
}

// Only the initial read may retry. Never replay a consent, code, or credential action.
async function initialStatus(token: string, current: () => boolean) {
  try {
    const result = await firstStatus(token);
    if (typeof result !== 'string' || !Object.hasOwn(unavailable, result)) return result;
  } catch (error) {
    if (!(error instanceof RetryStatus || error instanceof TypeError)) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 500));
  if (!current()) return null;
  return request(token, { action: 'status' });
}

export function FederatedCredentials({ token, refreshAccess, readSignInEmail, readSavedEmails, confirmCustody, grantMailbox, fixedMailbox, ownedName: presentedName, claimName, layout, onConnect = false }: Props) {
  // The page places the parts and the estate issues its own member credential.
  const inCard = !!layout;
  const [result, setResult] = useState<JourneyView | Gate | null>(null);
  const view = result && typeof result === 'object' && !('canonicalHome' in result) ? result : null;
  const generation = useRef(0);
  const [engaged, setEngaged] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [choices, setChoices] = useState<string[]>([]);
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<boolean | 'code-request' | 'name-not-owned' | 'name-step'>(false);
  const [ownedLabel, setOwnedLabel] = useState('');
  // A deliberate edit (even clearing the field) wins over a late vault read.
  const [email, setEmail] = useState<string | null>(null);
  const [signInEmail, setSignInEmail] = useState('');
  const [changingEmail, setChangingEmail] = useState(false);
  const [code, setCode] = useState('');
  // A saved challenge proves neither delivery nor which mailbox was used.
  const [requestedHere, setRequestedHere] = useState(false);
  const [label, setLabel] = useState('');
  const [retryIn, setRetryIn] = useState(0);
  const [inboxVersion, setInboxVersion] = useState(0);
  // Membership is confirmed once per sign-in, without a button.
  const [joining, setJoining] = useState(false);
  const [joinFailed, setJoinFailed] = useState(false);
  const joinTried = useRef(0);
  // The name being confirmed and saved, while that runs.
  const [naming, setNaming] = useState('');
  // The payment for that name was sent a moment ago: the claim's own card stays and says what became of it.
  const [paidNow, setPaidNow] = useState(false);
  const [otherName, setOtherName] = useState(false);
  // An issuer republishes its status after each new credential. A saved
  // credential that could not be verified is read again, three times at most.
  const rechecks = useRef(0);
  const [rechecking, setRechecking] = useState(false);
  useEffect(() => {
    const wait = view?.retryAfterSeconds ?? 0;
    setRetryIn(wait);
    if (wait <= 0) return;
    const until = Date.now() + wait * 1000;
    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setRetryIn(remaining);
      if (remaining === 0) clearInterval(interval);
    }, 1000);
    return () => clearInterval(interval);
  }, [view]);
  const clearPrivateInputs = () => {
    setCode('');
    setEmail(null);
    setChoices([]);
    setHint('');
  };
  useEffect(() => {
    const current = ++generation.current;
    clearPrivateInputs();
    setSignInEmail('');
    setEngaged(false);
    setDismissed(false);
    setResult(null);
    setProblem(false);
    setChangingEmail(false);
    setRequestedHere(false);
    setJoining(false);
    setJoinFailed(false);
    setNaming('');
    setPaidNow(false);
    rechecks.current = 0;
    setRechecking(false);
    setBusy(true);
    void initialStatus(token, () => current === generation.current)
      .then(v => { if (current === generation.current) setResult(v); })
      .catch(() => { if (current === generation.current) setProblem(true); })
      .finally(() => { if (current === generation.current) setBusy(false); });
    return () => { generation.current++; };
  }, [token]);
  const restore = async () => {
    if (!refreshAccess || busy || result !== 'access-required') return;
    const current = generation.current;
    setBusy(true);
    setProblem(false);
    clearPrivateInputs();
    try {
      await refreshAccess();
      if (current !== generation.current) return;
      const next = await request(token, { action: 'status' });
      if (current !== generation.current) return;
      setRequestedHere(false);
      setResult(next);
      setProblem(next === 'access-required');
    } catch {
      if (current === generation.current) setProblem(true);
    } finally { if (current === generation.current) setBusy(false); }
  };
  // The estate attests that this sign-in controls this agent. Nothing the
  // person typed is cleared, and a failure leaves every other card as it was.
  const join = async () => {
    if (busy) return;
    const current = generation.current;
    const live = () => current === generation.current;
    setBusy(true);
    setJoining(true);
    setJoinFailed(false);
    try {
      let next = await request(token, { action: 'join' });
      if (!live()) return;
      if (shown(next)) setResult(next);
      // Issued but not verifiable yet: finish the save with the same bounded retry.
      if (shown(next) && next.member === 'offered') {
        next = await saveOffer(token, 'EstateMember', live);
        if (!live()) return;
        if (shown(next)) setResult(next);
      }
      setJoinFailed(!shown(next) || next.member === 'none' || next.member === 'offered');
    } catch {
      if (live()) setJoinFailed(true);
    } finally {
      if (live()) { setJoining(false); setBusy(false); }
    }
  };
  useEffect(() => {
    // An estate that issues its own Estate Member never asks the Commons station for one.
    if (inCard || busy || !view?.memberOffered || view.member !== 'none' || joinTried.current === generation.current) return;
    joinTried.current = generation.current;
    void join();
  }, [view, busy, inCard]);
  const shown = (v: JourneyView | Gate | null): v is JourneyView => !!v && typeof v === 'object' && !('canonicalHome' in v);
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // One click: allow the vault record for this verification, then send one
  // code to the address named on the button. A code is never sent twice here.
  const verifyEmail = async (address: string) => {
    if (busy || !grantMailbox) return;
    const current = generation.current;
    const live = () => current === generation.current;
    setBusy(true);
    setEngaged(true);
    setProblem(false);
    let granted = false;
    try {
      let next = await request(token, { action: 'grant-mailbox', wire: await grantMailbox() });
      if (!live()) return;
      granted = true;
      setResult(next);
      if (!shown(next) || next.mailboxGrantRequired || next.emailRestartAvailable ||
          next.email !== 'none' || next.connection !== 'none') return;
      next = await request(token, { action: 'send', email: address });
      if (next === 'holder_mailbox_unavailable') throw Error('check_code_request');
      if (!live()) return;
      setRequestedHere(true);
      setChangingEmail(false);
      setResult(next);
    } catch {
      if (!live()) return;
      // A lost reply can hide a completed write. Read the state; never send again.
      const next = await request(token, { action: 'status' }).catch(() => null);
      if (!live()) return;
      if (granted) {
        setRequestedHere(false);
        setInboxVersion(n => n + 1);
        setProblem('code-request');
        setResult(next ?? 'holder_mailbox_unavailable');
      } else {
        setProblem(!(shown(next) && !next.mailboxGrantRequired));
        setResult(next);
      }
    } finally { if (live()) setBusy(false); }
  };
  // Ask the issuer to confirm a name this agent owns, then save the credential.
  // The same question is asked again while the issuer is still confirming, and
  // for a name claimed a moment ago that AP Commons has not finalized yet.
  // `paid`: asked the moment the payment is sent, while the claim's card follows that payment (Ring 0 spec 466 L44).
  // The issuer waits beside the chain for the name to arrive. A name that does not arrive soon is not an error here:
  // the card says whether it is pending or refunded, and asks again when the name is the person's.
  const getName = async (name: string, justClaimed = false, paid = false) => {
    if (busy) return;
    const current = generation.current;
    const live = () => current === generation.current;
    setBusy(true);
    setEngaged(true);
    setProblem(false);
    setNaming(name);
    setPaidNow(paid);
    // How long the same question is asked, not how often: a slow answer never shortens it.
    const began = Date.now();
    let refusals = 0;
    try {
      for (;;) {
        let next: JourneyView | Gate;
        try { next = await request(token, { action: 'enrol', name, ...(justClaimed ? { justClaimed: true as const } : {}) }); }
        catch (failure) {
          if (!(failure instanceof NameNotOwned) || !justClaimed || Date.now() - began > (paid ? 20_000 : 75_000)) throw failure;
          await pause(1000);
          if (!live()) return;
          continue;
        }
        if (!live()) return;
        setResult(next);
        if (!shown(next)) return;
        if (next.name === 'offered') {
          next = await saveOffer(token, 'NameRegistered', live);
          if (live()) setResult(next);
          return;
        }
        // Still confirming, or refused on one of the first tries: the issuer's
        // own checks may not have been current yet. The same question is asked again.
        const state = next.enrolment?.state;
        if (next.name !== 'none' || Date.now() - began > 120_000 || !(state === 'pending' || (state === 'refused' && ++refusals <= 3))) return;
        await pause(state === 'refused' ? 3000 : 1000);
        if (!live()) return;
      }
    } catch (failure) {
      if (!live()) return;
      if (failure instanceof NameNotOwned) { if (!paid) setProblem('name-not-owned'); return; }
      const next = await request(token, { action: 'status' }).catch(() => null);
      if (!live()) return;
      setProblem(shown(next) && (next.name === 'valid' || next.name === 'offered' ||
        (next.enrolment?.name === name && next.enrolment.state !== 'refused')) ? false : 'name-step');
      setResult(next);
    } finally { if (live()) { setNaming(''); setPaidNow(false); setBusy(false); } }
  };
  useEffect(() => {
    const unsure = !!view && [view.email, view.name, view.member].includes('unknown');
    if (!unsure || rechecks.current >= 3) { setRechecking(false); return; }
    if (busy) return;
    const current = generation.current;
    setRechecking(true);
    const timer = setTimeout(() => {
      if (current !== generation.current) return;
      rechecks.current++;
      void request(token, { action: 'status' }).then(next => {
        if (current === generation.current && shown(next)) setResult(next);
      }).catch(() => { if (current === generation.current) setRechecking(false); });
    }, 8000);
    return () => clearTimeout(timer);
  }, [view, busy]);
  const loadSaved = async () => {
    if (busy || !readSavedEmails) return;
    const current = generation.current;
    setBusy(true);
    setHint('');
    try {
      const addresses = await readSavedEmails();
      if (current !== generation.current) return;
      if (addresses.length === 1) setEmail(addresses[0]!);
      else if (addresses.length) setChoices(addresses);
      else setHint('No email is saved. Enter the address you want to verify.');
    } catch {
      if (current === generation.current) setHint('Could not read your saved email. Enter it here instead.');
    } finally { if (current === generation.current) setBusy(false); }
  };
  const run = async (action: JourneyAction | {action:'grant-mailbox'}) => {
    if (busy) return;
    const current = generation.current;
    setBusy(true);
    const requestingCode = action.action === 'send' || action.action === 'restart' || action.action === 'resend';
    if (action.action !== 'status') setEngaged(true);
    setProblem(false);
    clearPrivateInputs();
    try {
      const command = action.action === 'grant-mailbox'
        ? { action: 'grant-mailbox' as const, wire: await grantMailbox!() }
        : action;
      if (current !== generation.current) return;
      const next = command.action === 'accept'
        ? await saveOffer(token, command.type, () => current === generation.current) : await request(token, command);
      // The final mailbox check can fail after a challenge has been saved.
      // Reconcile once through the same path as a lost response.
      if (requestingCode && next === 'holder_mailbox_unavailable') throw Error('check_code_request');
      if (current !== generation.current) return;
      if (requestingCode || action.action === 'status' || action.action === 'grant-mailbox') setRequestedHere(requestingCode);
      setResult(next);
      if (action.action === 'send' || action.action === 'restart' || action.action === 'status') setChangingEmail(false);
      if (action.action === 'resend' || action.action === 'status') setInboxVersion(n => n + 1);
    } catch (failure) {
      if (current !== generation.current) return;
      // A plain answer about public chain state. Nothing was written.
      if (failure instanceof NameNotOwned) { setProblem('name-not-owned'); return; }
      // A lost reply can hide a completed write. Reconcile without resending.
      const next = action.action === 'status' ? null : await request(token, { action: 'status' }).catch(() => null);
      if (current !== generation.current) return;
      if (requestingCode) {
        // Status can identify an active request, never delivery or its recipient.
        setRequestedHere(false);
        setChangingEmail(false);
        setInboxVersion(n => n + 1);
        setProblem('code-request');
        const malformed = next && typeof next === 'object' && !('canonicalHome' in next) &&
          (!['none', 'code', 'verified'].includes(next.connection) || !Object.hasOwn(labels, next.email));
        setResult(!next || malformed ? 'holder_mailbox_unavailable' : next);
        return;
      }
      // The readback can already show the operation completed.
      const recovered = next && typeof next === 'object' && !('canonicalHome' in next) && (
        (action.action === 'grant-mailbox' && !next.mailboxGrantRequired) ||
        ((action.action === 'confirm' || action.action === 'resume') && next.connection === 'verified') ||
        (action.action === 'accept' && (action.type === 'EmailVerified' ? next.email :
          action.type === 'EstateMember' ? next.member : next.name) === 'valid') ||
        ((action.action === 'confirm-and-save' || action.action === 'connect-and-save') && next.connected && next.email === 'valid') ||
        (action.action === 'connect' && next.connected) ||
        (action.action === 'enrol' && next.enrolment?.name === action.name && next.enrolment.state !== 'refused') ||
        (action.action === 'disconnect' && next.connection === 'verified' && !next.connected)
      );
      setProblem(recovered ? false : action.action === 'enrol' ? 'name-step' : true);
      setResult(next);
    } finally { if (current === generation.current) setBusy(false); }
  };
  const changeMailbox = (change: boolean) => {
    clearPrivateInputs();
    setProblem(false);
    setChangingEmail(change);
  };
  const restart = !!view?.emailRestartAvailable;
  const suggestEmail = !fixedMailbox && !dismissed && !!view && (view.connection !== 'code' || restart) &&
    (!onConnect || engaged || (!view.emailDisconnected && (view.email === 'none' || view.email === 'offered')));
  useEffect(() => {
    setSignInEmail('');
    if (!suggestEmail || !readSignInEmail) return;
    let current = true;
    void readSignInEmail().then(address => {
      if (current && address) setSignInEmail(address);
    }).catch(() => {});
    return () => { current = false; };
  }, [readSignInEmail, suggestEmail, token]);
  // An in-flight challenge may belong to another mailbox. Never infer its recipient.
  const emailToVerify = fixedMailbox?.address ?? email ?? (suggestEmail && !changingEmail ? signInEmail : '');
  const receiptExpired = !!view?.emailReceiptExpired && !view.connected;
  const purchase = view?.purchase;
  const quote = purchase?.quote;
  const enrolment = purchase ? undefined : view?.enrolment;
  const ownedName = quote?.name ?? enrolment?.name;
  // The name this agent presents, or the one it last asked the issuer about.
  const knownName = presentedName ?? (enrolment?.state === 'refused' ? enrolment.name : undefined);
  const myName = knownName && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.me$/.test(knownName) ? knownName : '';
  const nameOpen = !!view?.nameEnrolment && !purchase && view.name === 'none' && (!enrolment || enrolment.state === 'refused');
  const steps: [string, boolean][] = !onConnect && view ? [
    ...(view.memberOffered || (view.member && view.member !== 'none') ? [['Estate Member', view.member === 'valid'] as [string, boolean]] : []),
    ['Email Verified', view.email === 'valid'],
    ...(view.nameEnrolment || view.name !== 'none' ? [['Name Registered', view.name === 'valid'] as [string, boolean]] : []),
  ] : [];
  const action = (title: string, a: JourneyAction, primary = false) => (
    <button type="button" disabled={busy} style={primary ? btnPrimarySty : btnSty} onClick={() => void run(a)}>{title}</button>
  );
  // Checking on sign-in is read-only. Never treat an unavailable estate, an
  // unknown standing, an existing credential or an opt-out as a missing VC.
  const refresh = action('Refresh', { action: 'status' });
  // A condition that replaces the whole ceremony. A page with its own layout shows it as that layout's notice.
  const instead = (notice: ReactNode) => layout
    ? layout({ view: null, busy, working: false, available: true, notice, status: null, email: null, name: null, refresh })
    : notice;
  if (result && typeof result === 'object' && 'canonicalHome' in result) return instead(
    <p className="ui-note">To check Email Verified, <a href={result.canonicalHome + '/credentials'} rel="noreferrer" referrerPolicy="no-referrer">
      open Credentials on {new URL(result.canonicalHome).hostname}</a>. Sign in there if asked.</p>
  );
  if (!dismissed && result === 'vault-key-required') return instead(
    <p className="ui-note" role="status" aria-busy={busy}>
      Home needs your approval to use your personal vault key. <a href="/vault-key">Review vault key access</a>,
      then return to Credentials.{' '}{action('Check again', { action: 'status' })}
    </p>
  );
  if (!dismissed && result === 'access-required') return instead(
    <div className="ui-note" role="status" aria-busy={busy}>
      <p>Home needs permission to check Email Verified in your vault. Refreshing Home’s access doesn’t share your email or send a code.</p>
      {problem && <p role="alert">Home couldn’t confirm vault access. Check your sign-in and try again.</p>}
      {refreshAccess && <button type="button" style={btnPrimarySty} disabled={busy}
        onClick={() => void restore()}>Refresh vault access</button>}{' '}
      {action('Check again', { action: 'status' })}
    </div>
  );
  if (!dismissed && (result === 'holder_session_unavailable' || result === 'credential_vault_unavailable' ||
      result === 'holder_mailbox_unavailable')) return instead(
    <p className="ui-note" role="status" aria-busy={busy}>
      {unavailable[result]}{' '}
      {problem === 'code-request' && 'Check the request status before asking for another code. '}
      {action('Check again', { action: 'status' })}
    </p>
  );
  if (onConnect && !dismissed && !engaged && !result && problem) return (
    <p className="ui-note">Home couldn’t check Email Verified. {action('Check again', { action: 'status' })}{' '}
      <a href="/credentials">Try again in Credentials</a>.</p>
  );
  if (onConnect && !dismissed && !engaged && result === 'custody') return (
    <p className="ui-note">To check for an Email Verified credential, <a href="/credentials">confirm your Home sign-in</a>.</p>
  );
  if (onConnect && (dismissed || (!engaged && (!view || view.emailDisconnected ||
    (view.email !== 'none' && view.email !== 'offered'))))) return null;
  // The estate's own name from this Home's configuration. Never a fixed one.
  const estateName = ESTATE_NAME || 'This estate';
  const badge = (type: BadgeType, title: string, status: Display) => (
    <div>
      <div role="status" aria-busy={status === 'unknown' && rechecking}><strong>{title}</strong> · {status === 'unknown' && rechecking ? 'Checking the issuer’s latest status…' : labels[status]}
        {type === 'EstateMember' && status === 'valid' && ' — ' + estateName + ' confirms your sign-in controls your agent here.'}</div>
      {type === 'EmailVerified' && status === 'valid' &&
        <div style={mutedText}>
          <p>Saved in your vault. This federation credential proves mailbox access without revealing the address.</p>
          {view?.emailIssuerDid?.startsWith('did:web:') &&
            <div>Issued by <code style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{view.emailIssuerDid}</code></div>}
        </div>}
      {type === 'NameRegistered' && status === 'valid' && ownedName && <div>{ownedName}</div>}
      {status === 'offered' && <p>
        {type === 'EmailVerified'
          ? 'The federation offers a credential proving mailbox access. It omits your address. Your agent checks the issuer and status before saving it.'
          : type === 'EstateMember'
          ? estateName + ' confirms your sign-in controls your agent here. Your agent checks the issuer and the status before saving the credential.'
          : 'AP Commons confirms your agent owns ' + ownedName + '. Your agent checks the issuer, the owner and the status before saving the credential.'}{' '}
        {type === 'EmailVerified' ? <>
          {!receiptExpired && action(view?.connected ? 'Save to my vault' : 'Connect and save', { action: 'connect-and-save' }, true)}{' '}
          {!view?.connected && action('Save without connecting', { action: 'accept', type }, receiptExpired)}{' '}
        </> : action('Verify and save in my vault', { action: 'accept', type }, true)}{' '}
        {action('Decline', { action: 'decline', type })}
      </p>}
    </div>
  );
  // The ceremony in parts. Rendered in this order they are the card this component has always been; a page with its
  // own layout places them in its cards instead.
  const statusPart = <>
      {!inCard && result === 'disabled' && <div role="status"><strong>Email Verified is unavailable on this estate.</strong> The federation issues the credential separately. Signing in again won’t issue it.</div>}
      {result === 'signed-out' && <div role="alert">Sign in again to check your federation credentials.</div>}
      {result === 'custody' && (confirmCustody ?? <div role="alert">Confirm with a credential that can sign for this Home.</div>)}
      {busy && !result && <div role="status">Checking your federation credentials…</div>}
      {problem === 'code-request' && view && !view.mailboxGrantRequired && !restart && view.connection === 'none' &&
        <p role="status">Home found no pending code request. Check the address and choose Send one code to try again.</p>}
      {problem === true && typeof result === 'object' && <div role="alert" style={errorText}>
        {!view ? 'Could not load your credentials. Choose Refresh to try again.' :
          view.mailboxGrantRequired ? 'Mailbox access was not confirmed. You can try again.' :
          restart || view.connection === 'none' ? 'Could not start email verification. Check the address and choose Send one code again.' :
          view.connection === 'code' ? 'Could not verify the code. Check the most recent eight digits or resume verification.' :
          view.email === 'offered' ? 'The offer is still available. Refresh before trying to save it again.' :
          'Could not complete this step. Choose Refresh to check your saved credentials.'}
      </div>}
  </>;
  const memberPart = <>
      {view && (joining || (view.memberOffered && view.member === 'none')) ? <div role="status" aria-busy={joining}>
        <strong>Estate Member</strong> · {joining ? 'Confirming your membership…' :
          joinFailed ? 'Not confirmed yet. Nothing was lost.' : labels.none}{' '}
        {!joining && <button type="button" disabled={busy} style={btnSty} onClick={() => void join()}>Check again</button>}
      </div> : view && view.member && view.member !== 'none' && <>
        {badge('EstateMember', 'Estate Member', view.member)}
        {joinFailed && view.member === 'offered' && <p role="status" style={mutedText}>Home could not verify the credential yet. You can save it in a moment.</p>}
      </>}
  </>;
  const emailPart = <>
      {suggestEmail && signInEmail && <div style={mutedText}>Signed in with <strong>{signInEmail}</strong></div>}
      {view?.mailboxGrantRequired && (grantMailbox && signInEmail && !onConnect ? <div>
        <strong>Email Verified</strong> · A credential that proves you control a mailbox. It keeps the address private.
        <p><button type="button" disabled={busy} style={btnPrimarySty}
          onClick={() => void verifyEmail(signInEmail)}>Verify {signInEmail}</button>{' '}
          <button type="button" disabled={busy} style={btnSty}
            onClick={() => void run({action:'grant-mailbox'})}>Use a different address</button></p>
        <p style={mutedText}>This sends one eight-digit code to that address, and lets your agent keep the verification record in your personal vault for 75 minutes. The address is shared with the federation email service only for verification.</p>
      </div> : <div>
        <strong>Private mailbox access</strong>
        <p>Your agent needs permission to read and update the email verification record in your personal vault for 75 minutes. You’ll choose an address and request the code separately.</p>
        {grantMailbox && <button type="button" disabled={busy} style={btnPrimarySty}
          onClick={() => void run({action:'grant-mailbox'})}>Allow mailbox access</button>}
      </div>)}
      {view && !view.mailboxGrantRequired && <>
        {onConnect && !engaged && !restart && view.email === 'offered' &&
          <p style={mutedText}>This offer applies to the mailbox you verified, even if you later added another address.</p>}
        {restart && <p role="status">The previous verification has ended. Request a new code to start again.</p>}
        {!restart && receiptExpired && <p role="status">The time to connect this mailbox has passed.
          {view.email === 'offered' && ' You can still save Email Verified without connecting.'}</p>}
        {!restart && view.email !== 'none' && badge('EmailVerified', 'Email Verified', view.email)}
        {(restart || (view.email === 'none' && (view.connection === 'none' || (view.connection === 'code' && changingEmail)))) && <form onSubmit={e => {
          e.preventDefault();
          void run({ action: restart ? 'restart' : 'send', email: emailToVerify.trim() });
        }}>
          <strong>{onConnect ? 'Get your Email Verified credential' : 'Verify an email with the federation'}</strong>
          <p style={mutedText}>{fixedMailbox ? fixedMailbox.instructions :
            'You can verify your sign-in email or enter a different address. The credential keeps the address private.'}</p>
          {!fixedMailbox && readSavedEmails && <div style={{ marginBottom: '.5rem' }}>
            {choices.length ? <label>Saved email{' '}
              <select style={{ ...inputSty, maxWidth: '100%' }} disabled={busy} defaultValue="" onChange={e => {
                setEmail(e.target.value);
                setChoices([]);
              }}>
                <option value="" disabled>Choose an address</option>
                {choices.map(address => <option key={address}>{address}</option>)}
              </select>
            </label> : <button type="button" style={btnSty} disabled={busy} onClick={() => void loadSaved()}>Use a saved email</button>}
            {hint && <p role="status" style={mutedText}>{hint}</p>}
          </div>}
          <label>Email to verify{' '}<input type="email" autoComplete="off" disabled={busy} style={{ ...inputSty, marginBottom: '.75rem' }} required maxLength={254}
            readOnly={!!fixedMailbox} value={emailToVerify} onChange={e => setEmail(e.target.value)} /></label>{' '}
          <button type="submit" disabled={busy} style={btnPrimarySty}>{restart ? 'Start again and send one code' : 'Send one code'}</button>{' '}
          {changingEmail && !restart && <button type="button" style={btnSty} disabled={busy} onClick={() => changeMailbox(false)}>Back to code</button>}
          {!fixedMailbox && <p style={mutedText}>Sending the code shares this address with the federation email service only for verification.</p>}
        </form>}
        {!restart && view.email === 'none' && view.connection === 'code' && !changingEmail && <form onSubmit={e => {
          e.preventDefault();
          const save = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'connect-and-save';
          void run(save ? { action: 'confirm-and-save', code } : { action: 'confirm', code });
        }}>
          <p role="status">
            {problem === 'code-request' ? 'A verification request is pending. Home can’t confirm delivery.' :
              requestedHere ? 'You requested a federation code. Home can’t confirm delivery.' :
              'You have an earlier verification request. Opening or refreshing Home doesn’t send a new code.'}
          </p>
          {fixedMailbox ? <div key={inboxVersion}>{fixedMailbox.inbox}</div> :
            <p>The latest eight-digit federation code expires after five minutes. Check your inbox and spam.
              If it’s missing or expired, choose <strong>Send another code</strong>. To switch addresses, choose <strong>Change email</strong>.</p>}
          <label>Eight-digit code{' '}<input required style={{ ...inputSty, marginBottom: '.75rem', letterSpacing: '.1em' }} autoComplete="one-time-code"
            disabled={busy} inputMode="numeric" pattern="[0-9]{8}" maxLength={8} value={code} onChange={e => setCode(e.target.value)} /></label>{' '}
          <p style={mutedText}>Connect this mailbox to Home and save Email Verified in your personal vault. Choose Verify only to review the offer first.</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem' }}>
            <button type="submit" value="connect-and-save" disabled={busy} style={btnPrimarySty}>Verify, connect and save</button>
            <button type="submit" value="verify-only" disabled={busy} style={btnSty}>Verify only</button>
            <button type="button" style={btnSty} disabled={busy || retryIn > 0}
              onClick={() => void run({ action: 'resend' })}>
              Send another code{retryIn > 0 ? ' in ' + retryIn + 's' : ''}
            </button>
            {!fixedMailbox && <button type="button" style={btnSty} disabled={busy} onClick={() => changeMailbox(true)}>Change email</button>}
          </div>
          <p style={mutedText}>Already entered your code? {action('Resume verification', { action: 'resume' })}</p>
        </form>}
        {!restart && !receiptExpired && view.connection === 'verified' && <div>
          <span>{view.connected ? 'Email connected to this Home.' : 'Mailbox confirmed. Connect it to this Home if you choose.'}</span>{' '}
          {view.connected ? action('Disconnect', { action: 'disconnect' }) :
            view.email !== 'offered' && action('Connect email', { action: 'connect' })}
          <div style={mutedText}>Disconnecting keeps your sign-in methods and saved credentials.</div>
        </div>}
      </>}
  </>;
  // Getting a name needs no email credential from the federation. In this component's own card it has always sat
  // under the mailbox permission step; a page with its own layout shows it without that wait.
  const namePart = <>
      {view && (inCard || !view.mailboxGrantRequired) && <>
        {!onConnect && view.name && view.name !== 'none' && !(inCard && view.name === 'valid') && badge('NameRegistered', 'Name Registered', view.name)}
        {!onConnect && view.protectedNaming && view.email === 'valid' && (!purchase || purchase.state === 'quoted') &&
          <form onSubmit={e => { e.preventDefault(); void run({ action: 'quote', name: label.toLowerCase() + '.me' }); }}>
            <label>Public name{' '}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.25rem', maxWidth: '100%' }}>
                <input required style={{ ...inputSty, minWidth: 0, width: '11rem' }} maxLength={63} pattern="[a-zA-Z0-9][a-zA-Z0-9\-]*"
                  value={label} onChange={e => setLabel(e.target.value)} />
                <span>.me</span>
              </span>
            </label>{' '}
            <button type="submit" disabled={busy} style={btnSty}>Check sponsorship</button>
          </form>}
        {!onConnect && naming && <div role="status" aria-busy="true">
          <strong>Name Registered</strong> · Confirming {naming} with AP Commons and saving your credential. This can take a minute.
        </div>}
        {!onConnect && !naming && nameOpen && myName && !otherName && <div>
          <p><strong>Name Registered</strong> · A credential that your agent owns {myName} on AP Commons. It contains the name and no other detail about you.</p>
          <button type="button" disabled={busy} style={btnPrimarySty} onClick={() => void getName(myName)}>Get Name Registered for {myName}</button>{' '}
          <button type="button" disabled={busy} style={btnSty} onClick={() => setOtherName(true)}>Use another name I own</button>
          {enrolment?.state === 'refused' && <p role="alert" style={errorText}>The issuer could not confirm that your agent registered {enrolment.name}. You can check again.</p>}
          {problem === 'name-not-owned' && <p role="alert" style={errorText}>AP Commons does not show your agent as the owner of that name.</p>}
        </div>}
        {!onConnect && (!naming || paidNow) && nameOpen && !myName && claimName && !otherName && <div>
          <p><strong>Name Registered</strong> · Choose your .me name. When it is yours, Home asks AP Commons for the credential and saves it in your vault.</p>
          {claimName(name => void getName(name, true), name => void getName(name, true, true))}
          {!naming && <button type="button" disabled={busy} style={btnSty} onClick={() => setOtherName(true)}>I already own a name</button>}
          {problem === 'name-not-owned' && <p role="alert" style={errorText}>AP Commons does not show your agent as the owner of that name yet. Choose Refresh in a moment.</p>}
        </div>}
        {!onConnect && !naming && nameOpen && (otherName || (!myName && !claimName)) &&
          <form onSubmit={e => { e.preventDefault(); void getName(ownedLabel.toLowerCase() + '.me'); }}>
            <p><strong>Name Registered</strong> · A credential that your agent owns a .me name on AP Commons. It contains the name and no other detail about you.</p>
            <label>A name you already own{' '}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.25rem', maxWidth: '100%' }}>
                <input required style={{ ...inputSty, minWidth: 0, width: '11rem' }} maxLength={63} pattern="[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?"
                  value={ownedLabel} onChange={e => setOwnedLabel(e.target.value)} />
                <span>.me</span>
              </span>
            </label>{' '}
            <button type="submit" disabled={busy} style={btnSty}>{busy ? 'Checking AP Commons…' : 'Check my name'}</button>
            <div style={mutedText}>The check reads public registry records and can take about 20 seconds.</div>
            {enrolment?.state === 'refused' && <p role="alert" style={errorText}>The issuer could not confirm that your agent registered {enrolment.name}. You can check again or try another name.</p>}
            {problem === 'name-not-owned' && <p role="alert" style={errorText}>AP Commons does not show your agent as the owner of that name. Check the spelling, or register the name first.</p>}
          </form>}
        {!onConnect && problem === 'name-step' && <p role="alert" style={errorText}>Home could not finish checking that name. Nothing was lost. You can check again.</p>}
        {!onConnect && !naming && enrolment?.state === 'pending' && view.name === 'none' && <div role="status">
          Confirming {enrolment.name} with the issuer.{' '}
          <button type="button" disabled={busy} style={btnSty} onClick={() => void getName(enrolment.name)}>Check again</button>
        </div>}
        {!onConnect && purchase?.state === 'quoted' && quote && view.email === 'valid' && <div>
          <strong>{quote.name} · {aprim(BigInt(quote.price))} APrim</strong>
          <p>Share only proof of mailbox access with {quote.audience} for this registration. The sponsor may keep no copy.</p>
          <p>Paid by {quote.payer} for {quote.beneficiary}. Quote expires {new Date(quote.expiresAt).toLocaleString()}.</p>
          {action('Share proof and register ' + quote.name, { action: 'purchase', operationId: quote.operationId, consent: true }, true)}
        </div>}
        {!onConnect && (purchase?.state === 'pending' || (purchase?.state === 'settled' && view.name === 'none')) && <div>
          Checking registration of {quote?.name}. {action('Resume without paying again', { action: 'reconcile' })}
        </div>}
        {!onConnect && purchase?.state === 'disputed' && <div role="alert">Your registration needs review. Keep the operation reference {quote?.operationId}.</div>}
      </>}
  </>;
  if (layout) return layout({ view, busy, working: !!naming, available: result !== 'disabled', notice: null, status: statusPart, email: emailPart, name: namePart, refresh });
  return (
    <section className="manage-card" aria-label="Federation credentials" aria-busy={busy}
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '1rem', marginBottom: '1rem', overflowWrap: 'anywhere' }}>
      <div className="manage-card-head">
        <span className="manage-card-label">Federation credentials</span>
        {refresh}
        {onConnect && <button type="button" style={btnSty} disabled={busy}
          onClick={() => { clearPrivateInputs(); setDismissed(true); }}>{view?.email === 'valid' ? 'Done' : 'Not now'}</button>}
      </div>
      {steps.length > 1 && <ol aria-label="Your federation credentials" style={{ display: 'flex', flexWrap: 'wrap', gap: '.4rem 1.2rem', listStyle: 'none', padding: 0, margin: 0 }}>
        {steps.map(([title, done], i) => <li key={title} aria-label={title + (done ? ', done' : ', not yet')} style={done ? { fontWeight: 600 } : mutedText}>
          <span aria-hidden="true">{done ? '✓' : i + 1 + '.'} {title}</span></li>)}
      </ol>}
      {statusPart}
      {memberPart}
      {emailPart}
      {namePart}
    </section>
  );
}
