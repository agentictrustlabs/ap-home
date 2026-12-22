'use client';
// Spec 397 W4 — CONNECTED ASSISTANTS: the apps this person authorized with their own wire (Claude through the Home MCP,
// above all). Each row says what the wire lets the app do — put a question to your agent as you, and nothing more —
// and REVOKES it on chain: the app's next ask is refused at your agent, in its words, and nothing this Home does can
// bring it back short of you authorizing again.
import { useEffect, useState } from 'react';
import { useSession } from '../../context/session';
import { AppGrantUpdateError, listAppGrants, forgetAppGrant, forgetAppGrantWire, forgetAppConsent, forgetAppPart, forgetSupersededWire, setAskEveryTime, type AppGrant, type AppGrantWire } from '../../lib/app-grants';
import { consentLinesFor } from '../../lib/consent-terms';
import { whitelabel } from '../../whitelabel/config';
import type { DelegationWire } from '../../lib/delegation';
import { actWireWords } from '../../lib/act-as-me';
import { revokeGrantedDelegation } from '../../connect-client';
import { signHashFor, type Via } from '../../home/onboarding';
import { BusyButton } from '../shared/BusyButton';
import { SkeletonRows } from '../../ui';

const fmt = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'no expiry');
const WHAT: Record<string, { can: string; cannot: string }> = {
  'ask-as-me': { can: 'Put a question to your agent as you — your records, your organizations, your playbook.', cannot: 'Sign anything: every act still waits for your signature at this Home.' },
  // Spec 397 §11 — the act rows are listed APART from the ask line: each wire is one act, revocable on its own.
  'act-as-me': { can: 'Ask your agent as you, and run the acts listed below without a second signature until each wire expires.', cannot: 'Run any act not listed below; pay anyone but the named payee, or more than the cap — those still wait for your signature.' },
};

const ASSISTANT_TEMPLATES = new Set(['ask-as-me', 'act-as-me']);

// Keep only the identifiers of confirmed revocations during reconciliation.
// A newer permission for the same app must still be available for review.
const identity = (wire: DelegationWire, ref?: string | null) =>
  ref?.toLowerCase() ?? [wire.delegator, wire.delegate, wire.authority, wire.salt, JSON.stringify(wire.caveats)].join(':').toLowerCase();

/** `kind` splits the one list by what the person came to the page for: assistants they let ask as them, or apps they signed into. */
export function AppGrantsPanel({ showEmpty = false, kind = 'assistants' }: { showEmpty?: boolean; kind?: 'assistants' | 'apps' } = {}) {
  const heading = kind === 'apps' ? 'What each app may do' : 'Connected assistants';
  const { session, agentAddress } = useSession();
  const [grants, setGrants] = useState<AppGrant[] | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  const warning = incomplete && <p role="alert">Home could not verify all restored app permissions. Refresh before changing your credentials.</p>;
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reconcile, setReconcile] = useState<string | null>(null);
  const [completed, setCompleted] = useState<Set<string>>(() => new Set());
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!session?.token) return;
    let current = true;
    void listAppGrants(session.token, value => { if (current) setIncomplete(value); })
      .then((all) => {
        if (!current) return;
        setGrants(all.filter((g) => ASSISTANT_TEMPLATES.has(g.template) === (kind === 'assistants')));
        setReconcile(null);
        setErr(null);
      })
      .catch(() => { if (current) { setGrants(null); setErr('Home could not load the permission list.'); } })
      .finally(() => { if (current) setBusy(null); });
    return () => { current = false; };
  }, [session?.token, kind, revision]);
  if (!session || !agentAddress) return null;
  if (reconcile) return (
    <div style={{ marginTop: '1.5rem' }} data-testid="app-grants">
      <h3>{heading}</h3>
      <p role="alert">{reconcile} Refresh the list to review the latest permissions.</p>
      {err && <p role="alert">{err}</p>}
      <BusyButton busy={busy === 'refresh'} busyLabel="Refreshing…" onClick={() => {
        setBusy('refresh'); setErr(null); setRevision(n => n + 1);
      }}>Refresh permissions</BusyButton>
    </div>
  );
  if (grants === null && err) {
    // The read failed: say so where the list would be — an empty panel would read as "none" (398 §6.3).
    return (
      <div style={{ marginTop: '1.5rem' }} data-testid="app-grants">
        <h3 style={{ margin: '0 0 .3rem', fontSize: '.95rem' }}>{heading}</h3>
        <p className="error" data-testid="app-grants-failed" style={{ fontSize: '.82rem' }}>{err}</p>
      </div>
    );
  }
  // STRUCTURE FIRST (owner, 2026-10-02): the heading + a skeleton while the grants read is out, not a blank nothing —
  // so the panel looks complete and does not read as "no assistants" before the read has even answered.
  if (grants === null) return (
    <div style={{ marginTop: '1.5rem' }} data-testid="app-grants">
      <h3 style={{ margin: '0 0 .3rem', fontSize: '.95rem' }}>{heading}</h3>
      <SkeletonRows rows={2} />
    </div>
  );
  if (grants.length === 0) {
    if (incomplete) return warning;
    if (!showEmpty) return null;
    return (
      <div className="ui-empty" data-testid="app-grants-empty">
        <span className="ui-empty-title">No assistant is connected</span>
        <span>Connect one from the assistant's side (Claude: add this Home as a connector) — it appears here with what it may do, and a button that stops it.</span>
      </div>
    );
  }
  const via = (session.via ?? 'passkey').toLowerCase() as Via;
  const change = (clientId: string, f: (g: AppGrant) => AppGrant) => setGrants((gs) => (gs ?? []).map((x) => (x.clientId === clientId ? f(x) : x)));

  // A failed list write never repeats a chain operation. Stop a batch on
  // the first conflict and offer only a fresh read of the owner's list.
  const update = async (key: string, work: (confirmed: Set<string>) => Promise<void>) => {
    const confirmed = new Set<string>();
    setBusy(key); setErr(null);
    try { await work(confirmed); }
    catch (e) {
      const message = e instanceof Error ? e.message : 'The request failed.';
      if (confirmed.size || (e instanceof AppGrantUpdateError && e.status !== 403)) {
        if (confirmed.size) setCompleted(previous => new Set([...previous, ...confirmed]));
        const receipt = confirmed.size === 1 ? 'One permission was revoked on chain. '
          : confirmed.size ? `${confirmed.size} permissions were revoked on chain. ` : '';
        setReconcile(receipt + message + (confirmed.size ? ' No new signature is needed for completed revocations.' : ''));
      } else setErr(message);
    } finally { setBusy(null); }
  };

  const revoke = async (g: AppGrant) => {
    const others = [
      ...(g.askDelegation ? [{ wire: g.askDelegation, ref: g.ask?.ref }] : []),
      ...(g.selfVaultGrant ? [{ wire: g.selfVaultGrant, ref: g.vault?.ref }] : []),
      ...(g.superseded ?? []),
    ];
    const count = (g.wires?.length ?? 0) + others.length;
    if (!window.confirm(`Revoke ${g.appName}${count ? ` and its ${count} other wire${count === 1 ? '' : 's'}` : ''}? It takes effect immediately on chain — its next ask is refused at your agent.`)) return;
    await update(g.clientId, async confirmed => {
      // Each act has its own delegator. Stop before requesting another
      // signature if the Home list has changed since the read.
      for (const w of g.wires ?? []) {
        const r = await revokeGrantedDelegation(w.wire, await signHashFor(via, w.wire.delegator, { token: session.token }));
        if (!r.ok) throw new Error(`${actWireWords(w)}: ${r.error}`);
        confirmed.add(identity(w.wire, w.ref));
        await forgetAppGrantWire(session.token, g.clientId, w.ref);
      }
      const signHash = await signHashFor(via, g.delegation.delegator, { token: session.token });
      for (const { wire, ref } of [...others, { wire: g.delegation, ref: g.ref }]) {
        const r = await revokeGrantedDelegation(wire, signHash);
        if (!r.ok) throw new Error(r.error);
        confirmed.add(identity(wire, ref));
      }
      await forgetAppGrant(session.token, g.clientId);
      setGrants((gs) => (gs ?? []).filter((x) => x.clientId !== g.clientId));
    });
  };
  const revokeOne = async (key: string, words: string, wire: DelegationWire, ref: string | null | undefined,
    forget: () => Promise<void>, after: () => void, impact = 'It takes effect immediately on chain.') => {
    if (!window.confirm(`Revoke ${words}? ${impact}`)) return;
    await update(key, async confirmed => {
      const r = await revokeGrantedDelegation(wire, await signHashFor(via, wire.delegator, { token: session.token }));
      if (!r.ok) throw new Error(r.error);
      confirmed.add(identity(wire, ref));
      await forget();
      after();
    });
  };
  const revokeWire = (g: AppGrant, w: AppGrantWire) =>
    revokeOne(w.ref, `this wire (${actWireWords(w)})`, w.wire, w.ref, () => forgetAppGrantWire(session.token, g.clientId, w.ref),
      () => change(g.clientId, x => ({ ...x, wires: (x.wires ?? []).filter(y => y.ref !== w.ref) })),
      `${g.appName} keeps asking as you. This act goes back to waiting for your signature.`);
  const lineRow = { display: 'flex', gap: '.6rem', alignItems: 'center', justifyContent: 'space-between', padding: '.25rem 0', borderTop: '1px solid var(--line, #e5e7eb)' } as const;
  return (
    <div style={{ marginTop: '1.5rem' }} data-testid="app-grants">
      <h3 style={{ margin: '0 0 .3rem', fontSize: '.95rem' }}>{heading}</h3>
      <p className="muted" style={{ margin: '0 0 .6rem', fontSize: '.82rem' }}>
        {kind === 'apps' ? <>Each holds a permission you signed, on any device. Revoking one disables it on chain.</> : <>Apps you let speak to your agent <b>as you</b>. Each holds a wire you signed; revoking it here disables the wire on chain.</>}
      </p>
      {warning}
      <fieldset disabled={busy !== null} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {grants.map((row) => {
        if (completed.has(identity(row.delegation, row.ref))) return (
          <p key={row.clientId} role="status">{row.appName} still appears on Home’s list. Its permission was revoked on chain. No new signature is needed.</p>
        );
        const g = completed.size ? {
          ...row,
          askDelegation: row.askDelegation && !completed.has(identity(row.askDelegation, row.ask?.ref)) ? row.askDelegation : undefined,
          selfVaultGrant: row.selfVaultGrant && !completed.has(identity(row.selfVaultGrant, row.vault?.ref)) ? row.selfVaultGrant : undefined,
          superseded: row.superseded?.filter(w => !completed.has(identity(w.wire, w.ref))),
          wires: row.wires?.filter(w => !completed.has(identity(w.wire, w.ref))),
        } : row;
        const what = WHAT[g.template] ?? { can: 'Know who you are when you sign in.', cannot: 'Anything you did not allow.' };
        const tpl = whitelabel.delegationTemplates[g.template];
        const agreed = g.terms ? consentLinesFor({ canDo: tpl?.canDo ?? [what.can], cannotDo: tpl?.cannotDo ?? [what.cannot] }, g.terms) : null;
        return (
          <div key={g.clientId} className="connected-app-card" data-testid={`app-grant-${g.clientId}`}>
            <div className="connected-app-head">
              <div className="connected-app-logo placeholder" aria-hidden="true">{g.appName.slice(0, 1).toUpperCase()}</div>
              <div>
                <div className="connected-app-name">{g.appName}</div>
                {g.restoredRef && g.clientId.startsWith('shared-site:') && (
                  <p>Several sites use this address. Home cannot identify which site received this permission. <code style={{ overflowWrap: 'anywhere' }}>{g.delegate}</code></p>
                )}
                <div className="connected-app-domain">{g.restoredRef ? 'restored' : 'since'} {fmt(g.issuedAt)} · until {fmt(g.validUntil)}{g.lastUsedAt ? ` · last signed in ${fmt(g.lastUsedAt)}` : ''}</div>
              </div>
            </div>
            {agreed ? (
              <>
                <ul className="consent-list can">{agreed.canDo.map((l) => <li key={l}>{l}</li>)}</ul>
                <ul className="consent-list cannot">{agreed.cannotDo.map((l) => <li key={l}>{l}</li>)}</ul>
              </>
            ) : (
              <>
                <ul className="consent-list can"><li>{what.can}</li></ul>
                <ul className="consent-list cannot"><li>{what.cannot}</li></ul>
              </>
            )}
            {(g.askDelegation || g.selfVaultGrant || (g.superseded ?? []).length > 0) && (
              <ul style={{ listStyle: 'none', padding: 0, margin: '.4rem 0' }} data-testid={`app-grant-others-${g.clientId}`}>
                {g.askDelegation && (
                  <li style={lineRow}><span style={{ fontSize: '.85rem' }}>Ask your agent as you <span className="muted">· until {fmt(g.ask?.validUntil ?? null)}</span></span>
                    <BusyButton className="btn ghost" busy={busy === `${g.clientId}:ask`} busyLabel="Revoking…" onClick={() => void revokeOne(`${g.clientId}:ask`, 'this wire', g.askDelegation!, g.ask?.ref, () => forgetAppPart(session.token, g.clientId, 'ask'), () => change(g.clientId, ({ askDelegation: _a, ...x }) => x))}>Revoke</BusyButton></li>
                )}
                {g.selfVaultGrant && (
                  <li style={lineRow}><span style={{ fontSize: '.85rem' }}>Keep its records in your vault <span className="muted">· until {fmt(g.vault?.validUntil ?? null)}</span></span>
                    <BusyButton className="btn ghost" busy={busy === `${g.clientId}:vault`} busyLabel="Revoking…" onClick={() => void revokeOne(`${g.clientId}:vault`, 'this wire', g.selfVaultGrant!, g.vault?.ref, () => forgetAppPart(session.token, g.clientId, 'vault'), () => change(g.clientId, ({ selfVaultGrant: _v, ...x }) => x))}>Revoke</BusyButton></li>
                )}
                {(g.superseded ?? []).map((s) => (
                  <li key={s.ref} style={lineRow} data-testid={`app-grant-superseded-${s.ref}`}><span style={{ fontSize: '.85rem' }}>An older permission, still live <span className="muted">· until {fmt(s.validUntil)}</span></span>
                    <BusyButton className="btn ghost" busy={busy === s.ref} busyLabel="Revoking…" onClick={() => void revokeOne(s.ref, 'this older permission', s.wire, s.ref, () => forgetSupersededWire(session.token, g.clientId, s.ref), () => change(g.clientId, (x) => ({ ...x, superseded: (x.superseded ?? []).filter((y) => y.ref !== s.ref) })))}>Revoke</BusyButton></li>
                ))}
              </ul>
            )}
            {g.terms && (
              <div style={{ display: 'flex', gap: '.6rem', alignItems: 'center', flexWrap: 'wrap', margin: '.4rem 0', fontSize: '.85rem' }}>
                <label><input type="checkbox" checked={!!g.askEveryTime} data-testid={`app-grant-ask-every-time-${g.clientId}`} onChange={(e) => {
                  const on = e.target.checked;
                  void update('ask-setting', async () => {
                    await setAskEveryTime(session.token, g.clientId, on);
                    change(g.clientId, ({ askEveryTime: _a, ...x }) => on ? { ...x, askEveryTime: true } : x);
                  });
                }} /> Ask me every time</label>
                <BusyButton className="btn ghost" busy={busy === 'forget:' + g.clientId} busyLabel="Forgetting…" data-testid={`app-grant-forget-${g.clientId}`} onClick={() => void update('forget:' + g.clientId, async () => {
                  await forgetAppConsent(session.token, g.clientId);
                  change(g.clientId, ({ terms: _t, ...x }) => x);
                })}>Forget this app</BusyButton>
              </div>
            )}
            {g.template === 'act-as-me' && (
              <div className="app-grant-acts" data-testid={`app-grant-acts-${g.clientId}`}>
                <p className="muted" style={{ margin: '.4rem 0 .3rem', fontSize: '.82rem' }}><b>Acts it may run without asking you</b> — one wire each:</p>
                {(g.wires ?? []).length === 0 && <p className="muted" style={{ fontSize: '.82rem' }}>none left — every act waits for your signature again</p>}
                <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                  {(g.wires ?? []).map((w) => (
                    <li key={w.ref} data-testid={`app-grant-wire-${w.capability}`} style={{ display: 'flex', gap: '.6rem', alignItems: 'center', justifyContent: 'space-between', padding: '.25rem 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
                      <span style={{ fontSize: '.85rem' }}><b>{w.capability}</b>{w.capability === 'treasury.payment.execute' ? <> — {actWireWords(w)}</> : null} <span className="muted">· until {fmt(w.validUntil)}</span></span>
                      <BusyButton className="btn ghost" busy={busy === w.ref} busyLabel="Revoking…" onClick={() => void revokeWire(g, w)} data-testid={`app-grant-wire-revoke-${w.capability}`}>Revoke this act</BusyButton>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <BusyButton className="btn ghost" busy={busy === g.clientId} busyLabel="Revoking on chain…" onClick={() => void revoke(g)} data-testid={`app-grant-revoke-${g.clientId}`}>{g.template === 'act-as-me' ? 'Revoke everything' : 'Revoke'}</BusyButton>
          </div>
        );
      })}
      </fieldset>
      {err && <p role="alert" style={{ color: '#b91c1c', fontSize: '.82rem' }}>{err}</p>}
    </div>
  );
}
