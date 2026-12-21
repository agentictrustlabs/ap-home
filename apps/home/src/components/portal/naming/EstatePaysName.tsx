'use client';
// "Front Range Faith covers this" (spec 460 §0b′) — on the purchase card, when this Home's estate pays for its people's
// names at the Commons name desk. At the moment the person presses the button, the estate's gate checks the badge
// (a verified email on this Home) and what the rule may still pay for them, and signs one payment; the person's own
// agent presents it; the estate's treasury pays the desk. A person who holds APrim can pay the desk themselves.
// Renders nothing on a Home without estate-services config (spec 460 §0d), or for an ending the desk does not sell.
import { useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { priceOf, toCoinUnits } from '@agenticprimitives/agent-naming';
import { BusyButton } from '../../shared/BusyButton';
import { btnPrimarySty, btnSty, errorText, inputSty, mutedText } from '../theme';
import { signHashFor, type Via } from '../../../home/onboarding';
import { askEstateGate, buyNameEstatePays, buyNameWithAprim, loadEstateServices, readAprimBalance } from '../../../home/estate-services-client';
import { APRIM_DECIMALS, APRIM_SYMBOL, aprim, coverageFrom, coverageLine, estateDisplayName, type Coverage, type EstateServicesPublic } from '../../../lib/estate-services';
import { whitelabel } from '../../../whitelabel/config';

export function EstatePaysName({ owner, via, token, tld, label, domainEmail, available, onDone }: {
  owner: Address; via: Via; token: string | null; tld: string; label: string;
  /** The person's answer to the domain rule, when the label is a domain. */
  domainEmail?: string;
  available: boolean;
  onDone: (name: string) => void;
}) {
  const [cfg, setCfg] = useState<EstateServicesPublic | null>(null);
  const [badgeEmail, setBadgeEmail] = useState('');
  const [coverage, setCoverage] = useState<Coverage>({ state: 'none' });
  const [held, setHeld] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<'estate' | 'self' | null>(null);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState<{ name: string; by: 'estate' | 'self'; presented: boolean } | null>(null);

  useEffect(() => { void loadEstateServices().then((a) => setCfg(a.enabled ? a : null)); }, []);
  const sells = !!cfg && !!cfg.coin.commonsSubregistries[tld];
  const price = (() => { if (!sells || label.length < 3) return null; try { return toCoinUnits(priceOf(label, tld)!, APRIM_DECIMALS); } catch { return null; } })();
  const estate = estateDisplayName(cfg?.credits ?? null, whitelabel.brand.name);

  useEffect(() => {
    if (!cfg || !sells) return;
    void readAprimBalance(cfg, owner).then(setHeld).catch(() => setHeld(null));
  }, [cfg, sells, owner]);

  // The gate's preview: does a rule cover this, does the person hold the badge now, and what is left for them.
  useEffect(() => {
    if (!cfg?.credits || !sells || !token || !available || price === null) { setCoverage({ state: 'none' }); return; }
    let live = true;
    const t = setTimeout(async () => {
      const a = await askEstateGate(token, { kind: 'naming', preview: true, label, tld, ...(badgeEmail ? { email: badgeEmail.trim() } : {}) });
      if (!live) return;
      // Before an email is named, the gate answers `badge_required / need: email`: the line asks for one.
      setCoverage(coverageFrom(a, price));
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [cfg, sells, token, available, label, tld, badgeEmail, price]);

  if (!cfg || !sells || label.length < 3) return null;

  const pay = async (by: 'estate' | 'self') => {
    if (!token) return;
    setBusy(by); setErr('');
    try {
      const signOwner = await signHashFor(via, owner, { token });
      const common = { cfg, token, person: owner, label, tld, signOwner, onStep: setStep, ...(domainEmail ? { domainEmail } : {}) };
      const r = by === 'estate' ? await buyNameEstatePays({ ...common, email: badgeEmail.trim() }) : await buyNameWithAprim(common);
      if (!r.ok) { setErr(r.error); return; }
      setDone({ name: `${label}.${tld}`, by, presented: r.presented });
      onDone(`${label}.${tld}`);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); setStep(''); }
  };

  if (done) {
    return (
      <div style={{ marginTop: '.7rem', padding: '.6rem .8rem', borderRadius: 10, background: 'var(--color-surface-2, #f6f1e7)', fontSize: '.85rem' }}>
        ✓ {done.name} is claimed at the Commons name desk — {done.by === 'estate' ? `${estate} paid for it` : `paid from your ${APRIM_SYMBOL}`}.
        {!done.presented && ' It is registered on AP Commons; it shows here once the bridge has delivered it.'}
      </div>
    );
  }

  const canSelf = held !== null && price !== null && held >= price && available;
  const showEstate = !!cfg.credits && coverage.state !== 'none';
  if (!showEstate && !canSelf) return null;
  return (
    <div style={{ marginTop: '.7rem', padding: '.6rem .8rem', borderRadius: 10, background: 'var(--color-surface-2, #f6f1e7)', fontSize: '.84rem' }}>
      {showEstate && (
        <>
          <p style={{ margin: '0 0 .4rem' }}>{coverage.state === 'covers' ? <strong>{coverageLine(estate, coverage, price)}</strong> : coverageLine(estate, coverage, price)}</p>
          <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <input value={badgeEmail} onChange={(e) => setBadgeEmail(e.target.value)} placeholder="your verified email on this Home" inputMode="email" aria-label="Your verified email on this Home" style={{ ...inputSty, flex: 1, minWidth: 200 }} disabled={busy !== null} />
            <BusyButton busy={busy === 'estate'} busyLabel={step || 'Claiming…'} style={btnPrimarySty} onClick={() => void pay('estate')} disabled={coverage.state !== 'covers' || busy !== null}>
              {`Claim — ${estate} pays`}
            </BusyButton>
          </div>
          <p style={{ ...mutedText, fontSize: '.76rem', margin: '.35rem 0 0' }}>Checked the moment you claim: nobody holds this as a balance, and nothing passes through you.</p>
        </>
      )}
      {canSelf && price !== null && (
        <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', marginTop: showEstate ? '.5rem' : 0, flexWrap: 'wrap' }}>
          <span style={mutedText}>You hold {aprim(held!)} {APRIM_SYMBOL}.</span>
          <BusyButton busy={busy === 'self'} busyLabel={step || 'Paying…'} style={btnSty} onClick={() => void pay('self')} disabled={busy !== null}>
            {`Pay ${aprim(price)} ${APRIM_SYMBOL} myself`}
          </BusyButton>
        </div>
      )}
      {err && <p style={{ ...errorText, fontSize: '.82rem', margin: '.4rem 0 0' }}>{err}</p>}
    </div>
  );
}
