'use client';
// A name being available and this agent still having a claim under its ending are separate questions.
// After submission only the receipt of that particular payment can determine its outcome.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { keccak256, toBytes, type Address } from 'viem';
import { btnSty } from '../theme';

type Claim = { state: 'checking' | 'unavailable' | 'unused' } | { state: 'claimed'; name?: string };
type Payment = 'checking' | 'pending' | 'claimed' | 'refunding' | 'refunded' | 'unavailable';
type Attempt = { label: string; tx: string | null };
type Submitted = (label: string, tx?: string) => void;
const labelPattern = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const validTx = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);

// Tab-local pointers to public transactions only. No authority, session, contact, payer or status is stored.
// A reload must recheck the pointer with the current session before reporting any outcome.
function recover(key: string): Attempt | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof v?.label === 'string' && labelPattern.test(v.label) && (validTx(v.tx) || v.tx === null)) {
      return { label: v.label, tx: v.tx };
    }
  } catch { /* Storage may be off. Still check the live claim. */ }
  return null;
}

async function read(query: Record<string, string>, signal: AbortSignal, token?: string) {
  const res = await fetch('/connect/estate-services?' + new URLSearchParams(query), {
    signal, cache: 'no-store', redirect: 'manual', headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  if (!res.ok) throw Error('unavailable');
  return res.json();
}

export async function readClaim(owner: string, tld: string, signal: AbortSignal): Promise<Claim> {
  return claimFrom((await read({ owner, tld }, signal)).claim, tld);
}
function claimFrom(claim: { state?: unknown; name?: unknown } | undefined, tld: string): Claim {
  if (claim?.state === 'unused' && claim.name === undefined) return { state: 'unused' };
  if (claim?.state !== 'claimed') return { state: 'unavailable' };
  const name = claim.name;
  if (typeof name === 'string' && name.endsWith('.' + tld) && labelPattern.test(name.slice(0, -tld.length - 1))) {
    return { state: 'claimed', name };
  }
  return { state: 'claimed' };
}

export function CommonsClaim({ owner, tld, scope, token, onDone, onPaid, children, plain, onPlainState }: {
  owner: Address; tld: string; scope: string; token: string | null; onDone: (name: string) => void;
  /** The payment for this name has just been sent from this page. It says nothing about who owns the name. */
  onPaid?: (name: string) => void;
  children: (submitted: Submitted) => ReactNode;
  /** The one-OK sheet (/approve-name): the same states in plain words, and told to the sheet, which owns the buttons. */
  plain?: boolean;
  onPlainState?: ((state: 'working' | 'stopped') => void) | undefined;
}) {
  const key = 'ap:commons-name:v1:' + keccak256(toBytes(scope));
  const [attempt, setAttempt] = useState<Attempt | null>(() => recover(key));
  const [claim, setClaim] = useState<Claim>({ state: 'checking' });
  const [payment, setPayment] = useState<Payment>('checking');
  const [check, setCheck] = useState(0);
  const [saved, setSaved] = useState(true);
  const submittedHere = useRef(false);
  const completion = useRef(onDone);
  useEffect(() => { completion.current = onDone; }, [onDone]);

  const submitted: Submitted = (label, tx) => {
    const next = { label, tx: validTx(tx) ? tx : null };
    try { sessionStorage.setItem(key, JSON.stringify(next)); } catch { setSaved(false); }
    submittedHere.current = true;
    setPayment('checking');
    setAttempt(next);
    if (next.tx) onPaid?.(label + '.' + tld);
  };

  const answered = useRef(false);
  useEffect(() => {
    // The answer about the payment brought the registrar's own, read after it.
    if (answered.current) { answered.current = false; return; }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    void readClaim(owner, tld, signal).then(
      c => { if (!controller.signal.aborted) setClaim(c); },
      () => { if (!controller.signal.aborted) setClaim({ state: 'unavailable' }); },
    );
    return () => controller.abort();
  }, [owner, tld, check, payment]);

  useEffect(() => {
    if (!attempt) return;
    const { label, tx } = attempt;
    if (!tx || !token) { setPayment('unavailable'); return; }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The relay carries the payment as soon as it is made, and the server stands by for it: one question usually does.
    const until = Date.now() + 180_000;
    const poll = async () => {
      let state: Payment = 'unavailable';
      let owned: Claim | null = null;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const body = await read({ owner, tld, label, tx }, signal, token);
        const result = body?.payment?.state;
        if (result === 'pending' || result === 'claimed' || result === 'refunding' || result === 'refunded') state = result;
        if (state === 'claimed' && body.claim) owned = claimFrom(body.claim, tld);
      } catch { /* An interrupted read is never a reason to pay again. */ }
      if (controller.signal.aborted) return;
      if (owned && payment !== state) { answered.current = true; setClaim(owned); }
      setPayment(state);
      if ((state === 'pending' || state === 'refunding') && Date.now() < until) timer = setTimeout(poll, 250);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [attempt, owner, tld, token, check]);

  // The purchase event proves what happened then. Only a fresh, matching registrar
  // read establishes current ownership. Never complete a handoff from tab history.
  const current = payment === 'claimed' && attempt && claim.state === 'claimed' &&
    claim.name === attempt.label + '.' + tld ? claim.name : null;
  useEffect(() => {
    if (current && submittedHere.current) {
      submittedHere.current = false;
      completion.current(current);
    }
  }, [current]);

  // The one-OK sheet hides its own buttons while a claim is being settled, and offers its way out when one stopped.
  const settling = !!attempt && !current && (payment === 'checking' || payment === 'pending');
  const stopped = (!!attempt && !current && !settling) || (!attempt && claim.state === 'unavailable');
  useEffect(() => { if (plain && (settling || stopped)) onPlainState?.(settling ? 'working' : 'stopped'); }, [plain, settling, stopped, onPlainState]);

  const recheck = <button type="button" style={btnSty} onClick={() => {
    setClaim({ state: 'checking' }); setPayment('checking'); setCheck(n => n + 1);
  }}>Check again</button>;
  const prior = claim.state === 'claimed' && <p>
    {claim.name ? <>Your agent already owns <strong>{claim.name}</strong> on AP Commons.</> : <>This agent has already used its .{tld} claim.</>}
    {' '}Each agent can claim one .{tld} name.
    {claim.name && <>{' '}<button type="button" style={btnSty} onClick={() => onDone(claim.name!)}>Continue with {claim.name}</button></>}
  </p>;

  if (plain) {
    const again = <button type="button" className="btn-ghost" onClick={() => { setClaim({ state: 'checking' }); setPayment('checking'); setCheck(n => n + 1); }}>Check again</button>;
    if (attempt) {
      return <div role="status">
        {current ? <p>Your name is set.</p>
          : settling ? <p>Setting your name…</p>
          : payment === 'refunding' || payment === 'refunded' ? <p>That name could not be set. Whoever paid for it gets the payment back.</p>
          : <><p>We could not confirm your name yet. Please do not try again; check again in a moment.</p>{again}</>}
      </div>;
    }
    if (claim.state === 'checking') return <p role="status">Checking…</p>;
    if (claim.state === 'claimed') return <div role="status">
      <p>{claim.name ? <>You already have a public name: <strong>{claim.name}</strong>.</> : <>You have already chosen your one public name.</>} It cannot be changed.</p>
      {claim.name && <button type="button" className="btn-primary" onClick={() => onDone(claim.name!)}>Continue</button>}
    </div>;
    if (claim.state !== 'unused') return <div role="status"><p>We could not check your name just now.</p>{again}</div>;
    return <>{children(submitted)}</>;
  }
  if (attempt) {
    const name = attempt.label + '.' + tld;
    return <div role="status">
      {current ? <p>✓ {current} is yours on AP Commons.</p> : <>
        {prior}
        {payment === 'claimed' && <p>AP Commons accepted the claim for {name}. Home hasn’t confirmed its current owner.</p>}
        {payment === 'checking' && <p>Checking the payment for {name}…</p>}
        {payment === 'pending' && <p>The payment for {name} is pending. Do not pay again.</p>}
        {payment === 'refunding' && <p>AP Commons declined the claim for {name}. The refund is on its way back to the payer.</p>}
        {payment === 'refunded' && <p>AP Commons declined the claim for {name}. The payer received a refund.</p>}
        {payment === 'unavailable' && <p>Home couldn’t confirm the payment for {name}. Do not pay again.
          {!attempt.tx && ' Home did not receive a transaction reference. Ask your estate to check the payment.'}</p>}
        {payment !== 'checking' && payment !== 'refunded' && recheck}
      </>}
      {attempt.tx && <details><summary>Transaction</summary><code style={{ overflowWrap: 'anywhere' }}>{attempt.tx}</code></details>}
      {!saved && <p>This tab can’t save the receipt. Keep a copy of the transaction before leaving.</p>}
      {payment === 'refunded' && <button type="button" style={btnSty} onClick={() => {
        try { sessionStorage.removeItem(key); } catch { /* Tab storage unavailable. */ }
        submittedHere.current = false;
        setClaim({ state: 'checking' }); setAttempt(null); setPayment('checking'); setCheck(n => n + 1);
      }}>Close receipt</button>}
    </div>;
  }
  if (claim.state === 'checking') return <p role="status">Checking your .{tld} claim on AP Commons…</p>;
  if (claim.state === 'claimed') return <div role="status">{prior}</div>;
  if (claim.state !== 'unused') return <div role="status"><p>Home couldn’t check your .{tld} claim on AP Commons. Payment is paused.</p>{recheck}</div>;
  return <>{children(submitted)}</>;
}
