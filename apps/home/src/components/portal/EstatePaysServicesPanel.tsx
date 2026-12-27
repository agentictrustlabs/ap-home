'use client';
// Estate pays services (spec 460 §0b′) — the operator's panel, on the estate organization's Treasuries page.
//
// The estate's treasury pays the federation's services for the estate's people, at the moment each person pays and
// only as the estate's rules allow. Two things make that true on chain, and both are this treasury's own acts, signed
// as the treasury (user operations from the org treasury's Smart Agent):
//   1. `EstateCredits.configure(estate, gate, dailyCap, onlyKind)` — names this Home's payment gate, a daily cap and
//      (here) no single kind. The estate id is the treasury's OWN address padded to 32 bytes (the config's
//      `credits.estateId`, which defaults to exactly that), the only id `configure` accepts from it; so this panel
//      shows only on the treasury the estate's own config names (`credits.treasury`).
//   2. `APrim.approve(EstateCredits, limit)` — the spending limit: the most it can ever take, revocable (zero).
// Renders nothing on a Home without estate-services config (spec 460 §0d) or on any other treasury.
import { useCallback, useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { BusyButton } from '../shared/BusyButton';
import { signHashFor, type Via } from '../../home/onboarding';
import { configureEstate, loadEstateServices, readAllowance, readAprimBalance, readEstateOnChain, setEstateAllowance } from '../../home/estate-services-client';
import { APRIM_SYMBOL, SERVICE_LABEL, aprim, estateDisplayName, estateIdOfTreasury, isTreasuryEstateId, operatorStep, toAprimUnits, type EstateOnChain, type EstateServicesPublic } from '../../lib/estate-services';
import { whitelabel } from '../../whitelabel/config';

const lc = (s: string) => s.toLowerCase();
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function EstatePaysServicesPanel({ treasury, via, token }: { treasury: Address; via: string; token: string | null }) {
  const [cfg, setCfg] = useState<EstateServicesPublic | null>(null);
  useEffect(() => { void loadEstateServices().then((a) => setCfg(a.enabled ? a : null)); }, []);
  if (!cfg?.credits?.treasury || lc(cfg.credits.treasury) !== lc(treasury) || !token) return null;
  return <Panel cfg={cfg} treasury={treasury} via={via as Via} token={token} />;
}

function Panel({ cfg, treasury, via, token }: { cfg: EstateServicesPublic; treasury: Address; via: Via; token: string }) {
  const credits = cfg.credits!;
  const estate = estateDisplayName(credits, whitelabel.brand.name);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [onChain, setOnChain] = useState<EstateOnChain | null | undefined>(undefined);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [cap, setCap] = useState(aprim(BigInt(credits.dailyCap)));
  const [limit, setLimit] = useState('1000');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');

  const reload = useCallback(() => {
    void readAprimBalance(cfg, treasury).then(setBalance).catch(() => setBalance(null));
    void readEstateOnChain(cfg).then(setOnChain).catch(() => setOnChain(null));
    void readAllowance(cfg, treasury).then(setAllowance).catch(() => setAllowance(null));
  }, [cfg, treasury]);
  useEffect(() => { reload(); }, [reload]);

  const step = onChain === undefined ? null : operatorStep({ treasury, homeGate: cfg.gate, onChain, allowance });

  const act = async (what: string, run: (sign: Awaited<ReturnType<typeof signHashFor>>) => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(what); setErr('');
    try {
      const sign = await signHashFor(via, treasury, { token });
      const r = await run(sign);
      if (!r.ok) setErr(r.error); else reload();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); }
  };
  const turnOn = () => {
    let dailyCap: bigint;
    try { dailyCap = toAprimUnits(cap); } catch { setErr(`The daily cap is whole ${APRIM_SYMBOL}, e.g. 1000.`); return; }
    if (dailyCap === 0n) { setErr('A daily cap of 0 pays nothing.'); return; }
    void act('configure', (signTreasury) => configureEstate({ cfg, treasury, dailyCap, signTreasury }));
  };
  const setSpend = (zero: boolean) => {
    let amount = 0n;
    if (!zero) { try { amount = toAprimUnits(limit); } catch { setErr(`The spending limit is whole ${APRIM_SYMBOL}, e.g. 1000.`); return; } }
    void act(zero ? 'revoke' : 'allow', (signTreasury) => setEstateAllowance({ cfg, treasury, amount, signTreasury }));
  };

  const row = (k: string, v: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.6rem', fontSize: '.84rem', padding: '.2rem 0' }}><span className="manage-card-blurb" style={{ margin: 0 }}>{k}</span><span>{v}</span></div>
  );
  const on = step === 'allowance' || step === 'ready';

  return (
    <div className="manage-card" style={{ marginTop: '1rem' }}>
      <div className="manage-card-head">
        <span className="manage-card-label">Estate pays services</span>
        <span className={`manage-card-badge${step === 'ready' ? ' live' : ''}`}>{step === 'ready' ? 'On' : step === null ? '…' : 'Not on'}</span>
      </div>
      <p className="manage-card-blurb">
        When someone in {estate} pays for a federation service — a name, AI tokens, the key service — this treasury can pay
        instead, if they hold the badge a rule names. Nobody holds credit: each payment is checked by this Home the moment
        it is made, and the treasury pays the service directly. You decide the daily cap and the most it can ever spend.
      </p>
      <ul style={{ margin: '.2rem 0 .6rem 1.1rem', fontSize: '.83rem', padding: 0 }}>
        {credits.rules.map((r) => (
          <li key={r.id}><strong>{r.badge === 'email-verified' ? 'Verified email' : r.badge === 'member' ? 'Anyone signed in' : r.badge}</strong> → up to {aprim(BigInt(r.limit))} {APRIM_SYMBOL} per person, for {r.kinds.map((k) => SERVICE_LABEL[k]).join(', ')}</li>
        ))}
      </ul>
      {row(`${APRIM_SYMBOL} in this treasury`, balance === null ? '…' : `${aprim(balance)} ${APRIM_SYMBOL}`)}
      {row('Paying through this Home', onChain === undefined ? '…' : !onChain || lc(onChain.treasury) === '0x0000000000000000000000000000000000000000' ? 'not turned on' : step === 'not-yours' ? `configured by ${short(onChain.treasury)}` : step === 'gate-differs' ? 'paused or another gate' : `on · daily cap ${aprim(onChain.dailyCap)} · paid today ${aprim(onChain.spentToday)}`)}
      {row('Spending limit', allowance === null ? '…' : allowance === 0n ? 'none' : `${aprim(allowance)} ${APRIM_SYMBOL}`)}
      {cfg.gate ? null : <p className="manage-card-blurb" style={{ color: 'var(--c-danger, #dc2626)' }}>This Home has no payment gate key, so it cannot sign payments. Its operator installs one first.</p>}

      {!isTreasuryEstateId(credits.estateId, treasury) && <p className="manage-card-blurb">This Home names the estate {short(credits.estateId)}, not this treasury’s own address ({short(estateIdOfTreasury(treasury))}). EstateCredits accepts only the treasury’s own address as its estate id: remove <code>credits.estateId</code> from the Home’s estate-services config so it defaults to it.</p>}

      {step === 'not-yours' && <p className="manage-card-blurb">This estate was turned on by another treasury ({short(onChain!.treasury)}). Only that treasury can change it.</p>}

      {cfg.gate && (step === 'configure' || step === 'gate-differs' || on) && (
        <div style={{ marginTop: '.6rem' }}>
          <p className="manage-card-blurb" style={{ margin: '0 0 .3rem' }}>
            <strong>{step === 'configure' ? '1. Turn on' : step === 'gate-differs' ? '1. Turn on again' : 'Daily cap'}</strong> — this Home’s gate ({short(cfg.gate)}) signs each payment; the treasury pays at most the daily cap per day, for any listed service.
          </p>
          <div style={{ display: 'flex', gap: '.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <input type="text" inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} aria-label={`Daily cap in ${APRIM_SYMBOL}`} disabled={busy !== null} style={{ width: 100 }} />
            <span className="manage-card-blurb" style={{ margin: 0 }}>{APRIM_SYMBOL} a day</span>
            <BusyButton busy={busy === 'configure'} busyLabel="Signing as the treasury…" className={on ? 'btn-ghost' : 'btn-primary'} onClick={turnOn} disabled={busy !== null}>
              {on ? 'Update daily cap' : 'Turn on estate payments'}
            </BusyButton>
          </div>
        </div>
      )}

      {on && (
        <div style={{ marginTop: '.7rem' }}>
          <p className="manage-card-blurb" style={{ margin: '0 0 .3rem' }}>
            <strong>{step === 'allowance' ? '2. Set the spending limit' : 'Spending limit'}</strong> — the most this treasury will ever pay for services in all. Revoke it to stop at once.
          </p>
          <div style={{ display: 'flex', gap: '.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <input type="text" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} aria-label={`Spending limit in ${APRIM_SYMBOL}`} disabled={busy !== null} style={{ width: 100 }} />
            <span className="manage-card-blurb" style={{ margin: 0 }}>{APRIM_SYMBOL}</span>
            <BusyButton busy={busy === 'allow'} busyLabel="Signing as the treasury…" className={step === 'allowance' ? 'btn-primary' : 'btn-ghost'} onClick={() => setSpend(false)} disabled={busy !== null}>
              Set spending limit
            </BusyButton>
            {allowance !== null && allowance > 0n && (
              <BusyButton busy={busy === 'revoke'} busyLabel="Signing as the treasury…" className="btn-ghost" onClick={() => setSpend(true)} disabled={busy !== null}>
                Revoke spending limit
              </BusyButton>
            )}
          </div>
        </div>
      )}
      {err && <p className="manage-card-blurb" style={{ margin: '.4rem 0 0', color: 'var(--c-danger, #dc2626)' }}>{err}</p>}
    </div>
  );
}
