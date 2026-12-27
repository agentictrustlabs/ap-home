'use client';
// Services (spec 460 §0b′) — the federation's metered services a person uses: AI tokens for their agent harness and
// the shared key service (KMS), prepaid in APrim at `FederationServices`. What is prepaid is the person's to USE,
// never to withdraw. Their estate may pay at the moment they prepay (the gate checks the badge and what is left for
// them), or they pay from APrim they hold. Renders nothing on a Home without estate-services config (spec 460 §0d).
import { useCallback, useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { BusyButton } from '../shared/BusyButton';
import { signHashFor, type Via } from '../../home/onboarding';
import { readVerifiedEmails } from '../../home/credentials';
import { askEstateGate, loadEstateServices, prepayService, readAprimBalance, readPrepaid } from '../../home/estate-services-client';
import { APRIM_SYMBOL, SERVICE_LABEL, aprim, coverageFrom, coverageLine, estateDisplayName, toAprimUnits, type Coverage, type EstateServicesPublic } from '../../lib/estate-services';
import { whitelabel } from '../../whitelabel/config';

type Metered = 'ai-tokens' | 'kms';
const METERED: Metered[] = ['ai-tokens', 'kms'];

export function EstateServicesCard({ person, via, token }: { person: Address | null; via: string; token: string | null }) {
  const [cfg, setCfg] = useState<EstateServicesPublic | null>(null);
  useEffect(() => { void loadEstateServices().then((a) => setCfg(a.enabled ? a : null)); }, []);
  if (!cfg || !person || !token) return null;
  return (
    <div className="manage-card" style={{ marginBottom: '1rem' }}>
      <div className="manage-card-head"><span className="manage-card-label">Services</span><span className="manage-card-badge live">{APRIM_SYMBOL}</span></div>
      <p className="manage-card-blurb">
        The federation’s services your agent uses, prepaid in {APRIM_SYMBOL}. What you prepay is yours to use, never to withdraw.
      </p>
      {METERED.map((k) => <ServiceRow key={k} cfg={cfg} kind={k} person={person} via={via as Via} token={token} />)}
    </div>
  );
}

function ServiceRow({ cfg, kind, person, via, token }: { cfg: EstateServicesPublic; kind: Metered; person: Address; via: Via; token: string }) {
  const [prepaid, setPrepaid] = useState<bigint | null>(null);
  const [held, setHeld] = useState<bigint | null>(null);
  const [amt, setAmt] = useState('5');
  const [email, setEmail] = useState('');
  const [coverage, setCoverage] = useState<Coverage>({ state: 'none' });
  const [busy, setBusy] = useState<'estate' | 'self' | null>(null);
  const [err, setErr] = useState('');
  const estate = estateDisplayName(cfg.credits ? { estateName: cfg.credits.estateName } : null, whitelabel.brand.name);
  const rule = cfg.credits?.rules.find((r) => r.kinds.includes(kind)) ?? null;
  const covered = !!rule;
  const needsEmail = rule?.badge === 'email-verified';
  const amount = (() => { try { return toAprimUnits(amt); } catch { return null; } })();

  const reload = useCallback(() => {
    void readPrepaid(cfg, kind, person).then(setPrepaid).catch(() => setPrepaid(null));
    void readAprimBalance(cfg, person).then(setHeld).catch(() => setHeld(null));
  }, [cfg, kind, person]);
  useEffect(() => { reload(); }, [reload]);
  // The badge email: the person's newest verified Security email, when the Home has one; they can change it.
  useEffect(() => {
    if (!needsEmail) return;
    let live = true;
    void readVerifiedEmails(person).then(list => {
      if (live && list[0]) setEmail(e => e || list[0]!);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [needsEmail, person]);

  useEffect(() => {
    if (!covered || amount === null || amount === 0n) { setCoverage({ state: 'none' }); return; }
    let live = true;
    const t = setTimeout(async () => {
      const a = await askEstateGate(token, { kind, preview: true, amount: amt.trim(), ...(needsEmail && email ? { email: email.trim() } : {}) });
      if (live) setCoverage(coverageFrom(a, amount));
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [covered, token, kind, amt, amount, email, needsEmail]);

  const go = async (by: 'estate' | 'self') => {
    if (amount === null || amount === 0n) { setErr(`Enter an amount of ${APRIM_SYMBOL}.`); return; }
    setBusy(by); setErr('');
    try {
      const signOwner = await signHashFor(via, person, { token });
      const r = await prepayService({ cfg, token, person, kind, amount, amountText: amt.trim(), estatePays: by === 'estate', ...(by === 'estate' && needsEmail && email ? { email: email.trim() } : {}), signOwner });
      if (!r.ok) { setErr(r.error); return; }
      reload();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); }
  };

  return (
    <div style={{ borderTop: '1px solid var(--color-border, #e5e7eb)', padding: '.55rem 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.5rem', fontSize: '.86rem' }}>
        <strong>{SERVICE_LABEL[kind].replace(/^./, (c) => c.toUpperCase())}</strong>
        <span className="manage-card-blurb" style={{ margin: 0 }}>prepaid {prepaid === null ? '…' : `${aprim(prepaid)} ${APRIM_SYMBOL}`}</span>
      </div>
      {rule && <p className="manage-card-blurb" style={{ margin: '.3rem 0' }}>{coverageLine(estate, coverage, amount) || `${estate} pays for this for people holding its ${rule.badge} badge.`}</p>}
      <div style={{ display: 'flex', gap: '.4rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '.3rem' }}>
        <input type="text" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} aria-label={`${APRIM_SYMBOL} to prepay for ${SERVICE_LABEL[kind]}`} disabled={busy !== null} style={{ width: 80 }} />
        <span className="manage-card-blurb" style={{ margin: 0 }}>{APRIM_SYMBOL}</span>
        {needsEmail && <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="your verified email on this Home" aria-label="Your verified email on this Home" disabled={busy !== null} style={{ flex: 1, minWidth: 180 }} />}
        {rule && (
          <BusyButton busy={busy === 'estate'} busyLabel="Prepaying…" className="btn-primary" onClick={() => void go('estate')} disabled={coverage.state !== 'covers' || busy !== null}>
            {rule.badge === 'accredited' ? 'Present badge and prepay' : `Prepay — ${estate} pays`}
          </BusyButton>
        )}
        {held !== null && amount !== null && amount > 0n && held >= amount && (
          <BusyButton busy={busy === 'self'} busyLabel="Prepaying…" className="btn-ghost" onClick={() => void go('self')} disabled={busy !== null}>
            {`Prepay from my ${APRIM_SYMBOL}`}
          </BusyButton>
        )}
      </div>
      {err && <p className="manage-card-blurb" style={{ margin: '.35rem 0 0', color: 'var(--c-danger, #dc2626)' }}>{err}</p>}
    </div>
  );
}
