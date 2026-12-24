'use client';
// "Front Range Faith covers this" (spec 460 §0b′) — on the purchase card, when this Home's estate pays for its people's
// names at the Commons name desk. At the moment the person presses the button, the estate's gate checks the badge
// (a verified email on this Home) and what the rule may still pay for them, and signs one payment; the person's own
// agent presents it; the estate's treasury pays the desk. A person who holds APrim can pay the desk themselves.
//
// WHEN COMMONS IS ANOTHER CHAIN (a Home on Front Range Town; names live on AP Commons): availability is Commons'
// answer, read through the federated naming service (`GET <naming>/api/name/<name>`, routed to the root), never this
// chain's table. The payment is made here (`EstateCredits.pay` with `chainId = Commons`, which bridges the coin and the
// request to the desk), the federation relays it, and the card asks Commons until the name is the person's.
//
// Renders nothing on a Home without estate-services config (spec 460 §0d), or for an ending the desk does not sell.
import { useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { BusyButton } from '../../shared/BusyButton';
import { btnPrimarySty, btnSty, errorText, inputSty, mutedText } from '../theme';
import { signHashFor, type Via } from '../../../home/onboarding';
import { readVerifiedEmails } from '../../../home/credentials';
import { askEstateGate, buyNameEstatePays, buyNameWithAprim, commonsNameStateOf, loadEstateServices, readAprimBalance, waitForCommonsName } from '../../../home/estate-services-client';
import { APRIM_SYMBOL, aprim, coverageFrom, coverageLine, estateDisplayName, isBridged, type CommonsNameState, type Coverage, type EstateServicesPublic } from '../../../lib/estate-services';
import { whitelabel } from '../../../whitelabel/config';

const OTHER = '__other__';

export function EstatePaysName({ owner, via, token, tld, label, domainEmail, available, onDone }: {
  owner: Address; via: Via; token: string | null; tld: string; label: string;
  /** The person's answer to the domain rule, when the label is a domain. */
  domainEmail?: string;
  /** This chain's availability (the card's own check) — used only when Commons IS this chain. */
  available: boolean;
  onDone: (name: string) => void;
}) {
  const [cfg, setCfg] = useState<EstateServicesPublic | null>(null);
  const [emails, setEmails] = useState<string[]>([]);
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState('');
  const [commons, setCommons] = useState<CommonsNameState | 'checking' | null>(null);
  const [coverage, setCoverage] = useState<Coverage>({ state: 'none' });
  const [held, setHeld] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<'estate' | 'self' | null>(null);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const [relaying, setRelaying] = useState<{ by: 'estate' | 'self'; late: boolean } | null>(null);
  const [done, setDone] = useState<{ name: string; by: 'estate' | 'self'; here: boolean } | null>(null);

  useEffect(() => { void loadEstateServices().then((a) => setCfg(a.enabled ? a : null)); }, []);
  const sells = !!cfg && !!cfg.coin.commonsSubregistries[tld];
  const bridged = !!cfg && isBridged(cfg.coin);
  const name = `${label}.${tld}`;
  const accredited = cfg?.credits?.rules.some(r => r.badge === 'accredited' && r.kinds.includes('naming'));
  // AP Commons' own price for this name, read from its registrar by this Home (never the package's table: the claim
  // reverts on any other number).
  const [price, setPrice] = useState<bigint | null>(null);
  useEffect(() => {
    if (!sells || label.length < 3) { setPrice(null); return; }
    let live = true;
    const t = setTimeout(async () => {
      const r = await fetch(`/connect/estate-services?name=${encodeURIComponent(`${label}.${tld}`)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null) as { price?: string } | null;
      if (live) setPrice(r?.price ? BigInt(r.price) : null);
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [sells, label, tld]);
  const estate = estateDisplayName(cfg?.credits ?? null, whitelabel.brand.name);
  // The badge email: one of the person's verified Security emails when the Home has them, else typed.
  const badgeEmail = accredited ? '' : (picked && picked !== OTHER ? picked : typed).trim();
  const free = bridged ? commons === 'available' : available;

  useEffect(() => {
    if (!cfg || !sells) return;
    void readAprimBalance(cfg, owner).then(setHeld).catch(() => setHeld(null));
    if (cfg.credits && !cfg.protectedNaming && !accredited) void readVerifiedEmails(owner).then((l) => { setEmails(l); if (l[0]) setPicked((p) => p || l[0]!); }).catch(() => setEmails([]));
  }, [cfg, sells, owner, accredited]);

  // Commons' answer for the name, when Commons is another chain (debounced, like the card's own check).
  useEffect(() => {
    if (!cfg || !sells || !bridged || label.length < 3) { setCommons(null); return; }
    let live = true;
    setCommons('checking');
    const t = setTimeout(async () => { const s = await commonsNameStateOf(cfg, name, owner); if (live) setCommons(s); }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [cfg, sells, bridged, name, label, owner]);

  // The gate's preview: does a rule cover this, does the person hold the badge now, and what is left for them.
  useEffect(() => {
    if (!cfg?.credits || cfg.protectedNaming || !sells || !token || !free || price === null) { setCoverage({ state: 'none' }); return; }
    let live = true;
    const t = setTimeout(async () => {
      const a = await askEstateGate(token, { kind: 'naming', preview: true, label, tld, ...(badgeEmail ? { email: badgeEmail } : {}) });
      // Before an email is named, the gate answers `badge_required / need: email`: the line asks for one.
      if (live) setCoverage(coverageFrom(a, price));
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [cfg, sells, token, free, label, tld, badgeEmail, price]);

  if (!cfg || !sells || label.length < 3) return null;

  const pay = async (by: 'estate' | 'self') => {
    if (!token) return;
    setBusy(by); setErr('');
    try {
      const signOwner = await signHashFor(via, owner, { token });
      const common = { cfg, token, person: owner, label, tld, signOwner, onStep: setStep, ...(domainEmail ? { domainEmail } : {}) };
      const r = by === 'estate' ? await buyNameEstatePays({ ...common, email: badgeEmail }) : await buyNameWithAprim(common);
      if (!r.ok) { setErr(r.error); return; }
      if (!bridged) { setDone({ name, by, here: r.presented }); onDone(name); return; }
      // Paid here; the federation relays the message to Commons, where the desk claims the name. Ask until it is hers.
      setBusy(null); setStep('');
      setRelaying({ by, late: false });
      const arrived = await waitForCommonsName(cfg, name, owner);
      if (!arrived) { setRelaying({ by, late: true }); return; }
      setRelaying(null);
      setDone({ name, by, here: false });
      onDone(name);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); setStep(''); }
  };

  const box = { marginTop: '.7rem', padding: '.6rem .8rem', borderRadius: 10, background: 'var(--color-surface-2, #f6f1e7)', fontSize: '.85rem' } as const;
  const paidBy = (by: 'estate' | 'self') => (by === 'estate' ? `${estate} paid for it` : `paid from your ${APRIM_SYMBOL}`);

  if (done) {
    return <div style={box}>✓ {done.name} is yours on AP Commons — {paidBy(done.by)}.</div>;
  }
  if (relaying) {
    return (
      <div style={box}>
        {relaying.late
          ? <>Paid — {paidBy(relaying.by)}. {name} has not reached AP Commons yet. The federation relays every payment; it will arrive without anything more from you. Come back in a few minutes.</>
          : <>Paid — {paidBy(relaying.by)}. The federation is carrying it to AP Commons, where {name} is claimed for you; that takes a minute or so. Checking…</>}
      </div>
    );
  }

  const canSelf = held !== null && price !== null && held >= price && free;
  const showEstate = !cfg.protectedNaming && !!cfg.credits && coverage.state !== 'none';
  // The email controls only when the rule that pays for names asks for a verified email (not for a demo person's badge).
  // The gate uses the first rule that covers a name: an email is asked for only when that rule wants one.
  const askEmail = cfg.credits?.rules.find((r) => r.kinds.includes('naming'))?.badge === 'email-verified';
  const commonsLine = !bridged || commons === null ? null
    : commons === 'checking' ? 'Checking AP Commons…'
    : commons === 'available' ? `${name} is free on AP Commons, where names live.`
    : commons === 'mine' ? `${name} is already yours on AP Commons.`
    : commons === 'target' ? name + ' points to your agent. Another account owns it on AP Commons.'
    : commons === 'taken' ? `${name} is taken on AP Commons.`
    : commons === 'unclaimable' ? `${name} cannot be claimed on AP Commons.`
    : 'AP Commons could not be asked just now; try again in a moment.';
  const protectedName = cfg.protectedNaming && tld === 'me' && free;
  if (!protectedName && !showEstate && !canSelf && !commonsLine) return null;
  return (
    <div style={{ ...box, fontSize: '.84rem' }}>
      {commonsLine && <p style={{ margin: '0 0 .4rem', ...mutedText }}>{commonsLine}</p>}
      {protectedName && <p><a href="/credentials">Review estate sponsorship under Credentials</a></p>}
      {showEstate && (
        <>
          <p style={{ margin: '0 0 .4rem' }}>{coverage.state === 'covers' ? <strong>{coverageLine(estate, coverage, price)}</strong> : coverageLine(estate, coverage, price)}</p>
          <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            {askEmail && emails.length > 0 && (
              <select value={picked} onChange={(e) => setPicked(e.target.value)} aria-label="Your verified email on this Home" disabled={busy !== null} style={{ ...inputSty, minWidth: 200 }}>
                {emails.map((m) => <option key={m} value={m}>{m}</option>)}
                <option value={OTHER}>another verified email…</option>
              </select>
            )}
            {askEmail && (emails.length === 0 || picked === OTHER) && (
              <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="your verified email on this Home" inputMode="email" aria-label="Your verified email on this Home" style={{ ...inputSty, flex: 1, minWidth: 200 }} disabled={busy !== null} />
            )}
            <BusyButton busy={busy === 'estate'} busyLabel={step || 'Claiming…'} style={btnPrimarySty} onClick={() => void pay('estate')} disabled={coverage.state !== 'covers' || busy !== null}>
              {accredited ? 'Present badge and claim' : `Claim — ${estate} pays`}
            </BusyButton>
          </div>
          <p style={{ ...mutedText, fontSize: '.76rem', margin: '.35rem 0 0' }}>
            Checked the moment you claim: nobody holds this as a balance, and nothing passes through you.
            {bridged && ' Names live on AP Commons: the payment is made here and the federation carries it there, which takes a minute or so.'}
          </p>
        </>
      )}
      {bridged && free && price !== null && held !== null && held < price && coverage.state !== 'covers' && (
        <p style={mutedText}>This name costs {aprim(price)} {APRIM_SYMBOL}. You hold {aprim(held)} {APRIM_SYMBOL}.</p>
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
