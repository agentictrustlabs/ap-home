'use client';
// "Front Range Faith covers this" (spec 460 §0b′) — on the purchase card, when this Home's estate pays for its people's
// names at the Commons name desk. The gate checks the applicable rule and the remaining allowance
// when the person presses the button. The estate signs one payment and the person's own
// agent presents it; the estate's treasury pays the desk. A person who holds APrim can pay the desk themselves.
//
// WHEN COMMONS IS ANOTHER CHAIN (a Home on Front Range Town; names live on AP Commons): availability is Commons'
// answer, read through the federated naming service (`GET <naming>/api/name/<name>`, routed to the root), never this
// chain's table. The payment is made here (`EstateCredits.pay` with `chainId = Commons`, which bridges the coin and the
// request to the desk). CommonsClaim checks the agent’s eligibility and the submitted transaction’s outcome.
//
// Renders nothing on a Home without estate-services config (spec 460 §0d), or for an ending the desk does not sell.
import { useEffect, useState, type ReactNode } from 'react';
import { CommonsClaim } from './CommonsClaim';
import type { Address } from '@agenticprimitives/types';
import { BusyButton } from '../../shared/BusyButton';
import { btnPrimarySty, btnSty, errorText, inputSty, mutedText } from '../theme';
import { signHashFor, type Via } from '../../../home/onboarding';
import { readVerifiedEmails } from '../../../home/credentials';
import { askEstateGate, buyNameEstatePays, buyNameWithAprim, commonsNameStateOf, loadEstateServices, readAprimBalance } from '../../../home/estate-services-client';
import { APRIM_SYMBOL, aprim, coverageFrom, coverageLine, estateDisplayName, isBridged, type CommonsNameState, type Coverage, type EstateServicesPublic } from '../../../lib/estate-services';
import { whitelabel } from '../../../whitelabel/config';
import { chainReady } from '../../../lib/chain-ready';
import { fetchNameCheck, nameCheckOf, type NameCheck } from '../../../lib/name-check';
import { NEW_PERSON_TLD } from '../../../lib/domain';

const OTHER = '__other__';
/** How long the typing must rest before a name is asked about. */
const TYPING_RESTS_MS = 150;

interface NameProps {
  children?: ReactNode;
  owner: Address; via: Via; token: string | null; tld: string; label: string;
  /** The person's answer to the domain rule, when the label is a domain. */
  domainEmail?: string;
  /** This chain's availability (the card's own check) — used only when Commons IS this chain. */
  available: boolean;
  onDone: (name: string) => void;
  onPaid?: (name: string) => void;
  /** ONE OK (/approve-name): the same checks, payment and claim, shown as a single button in plain words. The name
   *  was chosen elsewhere, so there is nothing to type; `onState` tells the sheet whether the name can be had. */
  plain?: { ok: string; busy: string; onState?: (state: PlainNameState, check?: NameCheck) => void };
}
/** What the one-OK sheet needs to know about the name: still asking, free, not to be had, or could not be asked. */
export type PlainNameState = 'checking' | 'free' | 'taken' | 'unknown' | 'working' | 'stopped';

export function EstatePaysName(props: NameProps) {
  const [cfg, setCfg] = useState<EstateServicesPublic | null>(null);
  useEffect(() => { void loadEstateServices().then(a => setCfg(a.enabled ? a : null)); }, []);
  const { owner, tld, token, onDone, onPaid } = props;
  if (!cfg || !cfg.coin.commonsSubregistries[tld]) return null;
  const scope = [cfg.coin.chainId, cfg.coin.commonsChainId, cfg.coin.commonsSubregistries[tld], owner, tld].join(':').toLowerCase();
  if (!isBridged(cfg.coin)) return <NameOffer key={scope} {...props} cfg={cfg} />;
  return <CommonsClaim key={scope} scope={scope} owner={owner} tld={tld} token={token} onDone={onDone} {...(onPaid ? { onPaid } : {})}
    {...(props.plain ? { plain: true, onPlainState: props.plain.onState } : {})}>
    {submitted => <>{props.children}<NameOffer {...props} cfg={cfg} submitted={submitted} /></>}
  </CommonsClaim>;
}

function NameOffer({ owner, via, token, tld, label, domainEmail, available, onDone, cfg, submitted, plain }: NameProps & {
  cfg: EstateServicesPublic; submitted?: (label: string, tx?: string) => void;
}) {
  const [emails, setEmails] = useState<string[]>([]);
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState('');
  const [commons, setCommons] = useState<CommonsNameState | 'checking' | null>(null);
  const [answer, setAnswer] = useState<{ about: string; said: Awaited<ReturnType<typeof askEstateGate>> } | null>(null);
  const [held, setHeld] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<'estate' | 'self' | null>(null);
  const [step, setStep] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState<{ name: string; by: 'estate' | 'self'; here: boolean } | null>(null);

  const bridged = !!submitted;
  const name = `${label}.${tld}`;
  // AP Commons' own price for this name, read from its registrar by this Home (never the package's table: the claim
  // reverts on any other number).
  const [price, setPrice] = useState<bigint | null>(null);
  useEffect(() => {
    setPrice(null); // another name's price says nothing about this one
    if (label.length < 3) return;
    let live = true;
    const t = setTimeout(async () => {
      const r = await fetch(`/connect/estate-services?name=${encodeURIComponent(`${label}.${tld}`)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null) as { price?: string } | null;
      if (live) setPrice(r?.price ? BigInt(r.price) : null);
    }, TYPING_RESTS_MS);
    return () => { live = false; clearTimeout(t); };
  }, [label, tld]);
  const estate = estateDisplayName(cfg?.credits ?? null, whitelabel.brand.name);
  // Match the gate's first rule. A domain ownership check belongs to the ticket alone.
  const rule = cfg?.credits?.rules.find(r => r.kinds.includes('naming'));
  const askEmail = !cfg?.protectedNaming && rule?.badge === 'email-verified';
  const accredited = rule?.badge === 'accredited';
  const badgeEmail = askEmail ? (picked && picked !== OTHER ? picked : typed).trim() : '';
  // THE NAMING SERVICE'S WHOLE ANSWER (`/connect/name-check`): every rule the claim is held to, asked as this owner so
  // a domain holder's proof counts. A name is offered only when it says yes; its sentence is shown when it says no.
  const [check, setCheck] = useState<NameCheck | null>(null);
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    setCheck(null);
    if (label.length < 3) return;
    // The check answers for a person's name. Another ending's rules are its own ticket's, as before.
    if (tld !== NEW_PERSON_TLD) { setCheck(nameCheckOf(label, `${label}.${tld}`, null)); return; }
    let live = true;
    const t = setTimeout(async () => { const c = await fetchNameCheck(label, owner); if (live) setCheck(c); }, TYPING_RESTS_MS);
    return () => { live = false; clearTimeout(t); };
  }, [label, tld, owner, recheck]);
  const free = (bridged ? commons === 'available' : available) && check?.claimable === true;

  useEffect(() => {
    void readAprimBalance(cfg, owner).then(setHeld).catch(() => setHeld(null));
  }, [cfg, owner]);

  useEffect(() => {
    if (!askEmail || !token) return;
    let live = true;
    void readVerifiedEmails(owner).then(list => {
      if (!live) return;
      setEmails(list);
      if (list[0]) setPicked(p => p || list[0]!);
    }).catch(() => { if (live) setEmails([]); });
    return () => { live = false; };
  }, [askEmail, owner, token]);

  // Commons' answer for the name, when Commons is another chain (debounced, like the card's own check).
  useEffect(() => {
    if (!bridged || label.length < 3) { setCommons(null); return; }
    let live = true;
    setCommons('checking');
    const t = setTimeout(async () => { const s = await commonsNameStateOf(cfg, name, owner); if (live) setCommons(s); }, TYPING_RESTS_MS);
    return () => { live = false; clearTimeout(t); };
  }, [cfg, bridged, name, label, owner]);

  // The gate's preview: does a rule cover this, does the person hold the badge now, and what is left for them. Asked
  // beside "is it free" and "what does it cost", which it does not need (Ring 0 spec 466 L41); shown only once the name
  // is free and its price is known.
  const asking = `${name} ${badgeEmail}`;
  useEffect(() => {
    if (!cfg?.credits || cfg.protectedNaming || !token || label.length < 3) return;
    let live = true;
    const t = setTimeout(async () => {
      chainReady(); // the claim that may follow writes to the chain
      const a = await askEstateGate(token, { kind: 'naming', preview: true, label, tld, ...(badgeEmail ? { email: badgeEmail } : {}) });
      // Before an email is named, the gate answers `badge_required / need: email`: the line asks for one.
      if (live) setAnswer({ about: asking, said: a });
    }, TYPING_RESTS_MS);
    return () => { live = false; clearTimeout(t); };
  }, [cfg, token, label, tld, badgeEmail, asking]);
  const coverage: Coverage = free && price !== null && answer?.about === asking && cfg.credits && !cfg.protectedNaming && token
    ? coverageFrom(answer.said, price) : { state: 'none' };
  // For the one-OK sheet: what Commons said about the name, in the four answers the sheet acts on.
  const plainState: PlainNameState = !check ? 'checking' : check.reason === 'unavailable' ? 'unknown' : !check.claimable ? 'taken'
    : !bridged ? (available ? 'free' : 'taken')
    : commons === null || commons === 'checking' ? 'checking' : commons === 'available' ? 'free'
    : commons === 'taken' || commons === 'unclaimable' || commons === 'target' ? 'taken' : 'unknown';
  const tellPlain = plain?.onState;
  useEffect(() => { tellPlain?.(plainState, check ?? undefined); }, [tellPlain, plainState, check]);

  if (label.length < 3) return null;

  const pay = async (by: 'estate' | 'self') => {
    if (!token || busy || !free) return;
    setBusy(by); setErr('');
    try {
      const signOwner = await signHashFor(via, owner, { token });
      const common = { cfg, token, person: owner, label, tld, signOwner, onStep: setStep, ...(domainEmail ? { domainEmail } : {}) };
      const r = by === 'estate' ? await buyNameEstatePays({ ...common, ...(badgeEmail ? { email: badgeEmail } : {}) }) : await buyNameWithAprim(common);
      if (!r.ok) {
        if (submitted && r.uncertain) submitted(label, r.txHash);
        else if (plain) {
          // Refused after a yes (something changed in between): ask the naming service again and say ITS sentence.
          const again = tld === NEW_PERSON_TLD ? await fetchNameCheck(label, owner) : nameCheckOf(label, `${label}.${tld}`, null);
          setCheck(again);
          setErr(again.claimable ? 'That did not work, and nothing was changed.' : '');
        } else { setErr(r.error); setRecheck((n) => n + 1); }
        return;
      }
      if (submitted) { submitted(label, r.txHash); return; }
      setDone({ name, by, here: r.presented });
      onDone(name);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); setStep(''); }
  };

  const box = { marginTop: '.7rem', padding: '.6rem .8rem', borderRadius: 10, background: 'var(--color-surface-2, #f6f1e7)', fontSize: '.85rem' } as const;
  const paidBy = (by: 'estate' | 'self') => (by === 'estate' ? `${estate} paid for it` : `paid from your ${APRIM_SYMBOL}`);

  if (done) {
    return <div style={box}>✓ {done.name} is yours on AP Commons — {paidBy(done.by)}.</div>;
  }
  const canSelf = held !== null && price !== null && held >= price && free;
  const showEstate = !cfg.protectedNaming && free && !!cfg.credits && coverage.state !== 'none';
  const commonsLine = !bridged || commons === null ? null
    : commons === 'checking' ? 'Checking AP Commons…'
    : commons === 'available' ? `${name} is free on AP Commons, where names live.`
    : commons === 'mine' ? `${name} is already yours on AP Commons.`
    : commons === 'target' ? name + ' points to your agent. Another account owns it on AP Commons.'
    : commons === 'taken' ? `${name} is taken on AP Commons.`
    : commons === 'unclaimable' ? `${name} cannot be claimed on AP Commons.`
    : 'AP Commons could not be asked just now; try again in a moment.';
  const protectedName = cfg.protectedNaming && tld === 'me' && free;
  const emailPicker = (
    <>
      {askEmail && emails.length > 0 && (
        <select value={picked} onChange={(e) => setPicked(e.target.value)} aria-label="Your verified email on this Home" disabled={busy !== null} style={{ ...inputSty, minWidth: 200 }}>
          {emails.map((m) => <option key={m} value={m}>{m}</option>)}
          <option value={OTHER}>another verified email…</option>
        </select>
      )}
      {askEmail && (emails.length === 0 || picked === OTHER) && (
        <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="your verified email on this Home" inputMode="email" aria-label="Your verified email on this Home" style={{ ...inputSty, flex: 1, minWidth: 200 }} disabled={busy !== null} />
      )}
    </>
  );
  if (plain) {
    // The same decisions as the card below, as one button. Who pays is said only when somebody does.
    if (plainState !== 'free') return plainState === 'checking' ? <p role="status" style={mutedText}>Checking…</p> : null;
    const deciding = price === null || held === null || (!!cfg.credits && !cfg.protectedNaming && !!token && answer?.about !== asking);
    const byEstate = showEstate && coverage.state === 'covers';
    const payer = byEstate ? 'estate' : canSelf ? 'self' : null;
    const costs = price !== null && price > 0n;
    // Who pays is said only when the person pays or must do something. A name the estate covers costs them nothing
    // and asks nothing of them, so nothing is said.
    const needsEmail = showEstate && coverage.state === 'badge' && askEmail;
    return (
      <div>
        {needsEmail && <p style={{ margin: '0 0 .6rem' }}>Choose one of your verified email addresses to continue.</p>}
        {costs && !byEstate && canSelf && <p style={{ margin: '0 0 .6rem' }}>This name has a cost of {aprim(price!)}, taken from your balance here.</p>}
        {!deciding && !payer && !protectedName && !needsEmail && <p role="alert" style={{ margin: '0 0 .6rem' }}>This name cannot be set from here just now.</p>}
        {protectedName && <p style={{ margin: '0 0 .6rem' }}><a href="/credentials">Review estate sponsorship under Credentials</a></p>}
        {showEstate && askEmail && <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', margin: '0 0 .6rem' }}>{emailPicker}</div>}
        {deciding && <p role="status" style={mutedText}>Checking…</p>}
        <BusyButton className="btn-primary" busy={busy !== null} busyLabel={plain.busy} onClick={() => { if (payer) void pay(payer); }} disabled={deciding || !payer || busy !== null}>{plain.ok}</BusyButton>
        {err && <p role="alert" style={{ ...errorText, fontSize: '.9rem', margin: '.6rem 0 0' }}>{err} You can try again.</p>}
      </div>
    );
  }
  // The naming service's no, in its own words (its technical detail on this page, when it has one).
  const refused = check && !check.claimable && (!bridged || commons === 'available' || check.reason !== 'taken') ? (check.detail ?? check.message) : null;
  if (!protectedName && !showEstate && !canSelf && !commonsLine && !refused) return null;
  return (
    <div style={{ ...box, fontSize: '.84rem' }}>
      {commonsLine && !refused && <p style={{ margin: '0 0 .4rem', ...mutedText }}>{commonsLine}</p>}
      {refused && <p role="status" style={{ margin: '0 0 .4rem', ...errorText }}>{refused}</p>}
      {protectedName && <p><a href="/credentials">Review estate sponsorship under Credentials</a></p>}
      {showEstate && (
        <>
          <p style={{ margin: '0 0 .4rem' }}>{coverage.state === 'covers' ? <strong>{coverageLine(estate, coverage, price)}</strong> : coverageLine(estate, coverage, price)}</p>
          <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            {emailPicker}
            <BusyButton busy={busy === 'estate'} busyLabel={step || 'Claiming…'} style={btnPrimarySty} onClick={() => void pay('estate')} disabled={coverage.state !== 'covers' || busy !== null}>
              {accredited ? 'Present badge and claim' : `Claim — ${estate} pays`}
            </BusyButton>
          </div>
          <p style={{ ...mutedText, fontSize: '.76rem', margin: '.35rem 0 0' }}>
            Checked the moment you claim: nobody holds this as a balance, and nothing passes through you.
            {bridged && ' AP Commons checks the claim after payment. If it declines, the refund goes back to the payer.'}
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
