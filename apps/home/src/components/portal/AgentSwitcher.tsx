'use client';
// The WORKSPACE switcher (spec 315) — sits right of the site name in the topbar, ported from the
// impact home's ContextSwitcher. Lists ONLY the custodial smart agents the connected person is
// responsible for, grouped by the ADR-0046 classification (PROV-O trichotomy): YOU (person), the
// ORGANIZATIONS you steward, and the SERVICES you manage (treasury is a service ROLE — any future
// service-class agent lands in the same group). Under each service's name we render its authority
// lineage — the custody chain it was spawned under (you → treasury vs you → org → treasury) — so
// a person's service and an org's service read differently at a glance. Selecting a workspace
// scopes the left nav; switching = navigating (the shell derives the scope from the URL).
// Connected apps are external grants with no custody — they stay in the person nav (/apps).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useSession, ACTING_AS_RETURN_KEY } from '../../context/session';
import { useManagedAgents } from './ManagedAgents';
import { parseWorkspacePath, orgHref, serviceHref } from '../../lib/workspace';
import { agentClassOf, orgKindWordOf, kindWordOf, authorityLineage } from '../../lib/agent-class';
import { UserIcon, BuildingIcon, LandmarkIcon, CheckIcon } from '../shared/Icons';
import { nameLabel } from '../../lib/domain';
import { Popover } from '../shared/ui';
import { actingBasis } from '../../lib/acting-basis';
import { useOwnPhoto } from './chat/use-avatar';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const lc = (s: string) => s.toLowerCase();

// Spec 425 — ENTER AS A PERSONA. A persona can do everything a person can, but its surfaces (Work, Contacts,
// grants) read the ACTING agent's own data — so to be a persona you must ACT AS it, not view it under your session
// (which would show YOUR data under its name). `demo-signin { sa, as }` mints a session acting as the persona
// (steer-verified: the persona must be a `self` in your own tree), and we switch the whole Home to it. The return
// stash keeps the session you left so "your home" brings you back without re-onboarding. It lives for ONE
// connection: `signOut`, `/logout` and a fresh `openSession` all drop it (session.tsx), so the next person to
// connect in this browser is never offered a return to someone else's session.
const RETURN_KEY = ACTING_AS_RETURN_KEY;

export function AgentSwitcher() {
  const { session, profile, agentAddress, agentName, personName, openSession, settingUp } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { agents } = useManagedAgents(settingUp ? null : session?.token ?? null); // a new person's vault is not readable yet
  const [acting, setActing] = useState(false);
  // A refused switch is SAID, never swallowed (audit 2026-12-02 CR-5 review): demo-signin decides `as` by on-chain
  // custody, and a name it refuses must not look like a switch that silently did nothing.
  const [enterError, setEnterError] = useState<string | null>(null);
  useEffect(() => { try { setActing(!!localStorage.getItem(RETURN_KEY)); } catch { /* private mode */ } }, [session?.token]);

  const enterAs = useCallback(async (personaSa: string) => {
    if (!session || !agentAddress) return;
    setEnterError(null);
    try {
      const res = await fetch('/connect/demo-signin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sa: agentAddress, as: personaSa, client_id: 'demo-web' }) });
      const d = (await res.json().catch(() => ({}))) as { homeSession?: string; session?: string; error?: string };
      const token = d.homeSession || d.session;
      if (!token) throw new Error(d.error || 'could not enter as this name');
      // Keep the session we are leaving (unless we're already acting-as — then the stash is the ORIGINAL you).
      try { if (!localStorage.getItem(RETURN_KEY)) localStorage.setItem(RETURN_KEY, JSON.stringify({ token: session.token, via: session.via })); } catch { /* ignore */ }
      await openSession(token, session.via, false);
      setOpen(false);
      router.push('/');
    } catch (e) {
      // The row stays; nothing switched — and the person is told why.
      setEnterError(e instanceof Error ? e.message : 'could not enter as this name');
    }
  }, [session, agentAddress, openSession, router]);

  const returnToYourHome = useCallback(async () => {
    let stash: { token?: string; via?: string } | null = null;
    try { stash = JSON.parse(localStorage.getItem(RETURN_KEY) || 'null'); localStorage.removeItem(RETURN_KEY); } catch { /* ignore */ }
    setActing(false);
    setOpen(false);
    if (stash?.token) { await openSession(stash.token, stash.via || session?.via || 'passkey', false); }
    router.push('/');
  }, [openSession, router, session?.via]);

  const active = useMemo(() => parseWorkspacePath(pathname ?? '/'), [pathname]);
  const allOrgs = agents.filter((a) => agentClassOf(a.kind) === 'org');
  // spec 318: custody vs membership are DIFFERENT relations — stewarded orgs (you control them)
  // vs orgs you belong to (authority-only: channels + visibility, no custody).
  const orgs = allOrgs.filter((a) => a.relationship !== 'member');
  const memberOrgs = allOrgs.filter((a) => a.relationship === 'member');
  const services = agents.filter((a) => agentClassOf(a.kind) === 'service');
  // OTHER PEOPLE OF YOURS. They are person-class, so they matched neither filter above and the dropdown
  // showed one hardcoded row — "your home" — and then jumped to organizations. A custodian who had
  // chartered a second person could not see it anywhere, which is the same as not having it.
  const people = agents.filter((a) => agentClassOf(a.kind) === 'person');

  if (!session || !profile) return null;

  // The PROFILE name leads when the person gave one ("Rich Pedersen"); the handle is the fallback, and it
  // stays visible as the person row's sub-line so the canonical name is never hidden.
  const handleLabel = agentName ? nameLabel(agentName) : agentAddress ? short(agentAddress) : 'You';
  const personLabel = personName ?? handleLabel;
  const lineageFor = (a: (typeof agents)[number]) =>
    // The KIND WORD leads (workspace · you → …): every row answers "what class of agent is this"
    // in place, the same way org rows lead with organization/team.
    `${kindWordOf(a.kind)} · ${authorityLineage(a, agents, 'you', agentAddress ?? undefined)
      .map((n) => (n === 'you' || n === 'unnamed' ? n : nameLabel(n)))
      .join(' → ')}`;

  const activeOrg = active.kind === 'org' ? allOrgs.find((o) => lc(o.agent) === lc(active.org)) : undefined;
  const activeService = active.kind === 'service' ? services.find((t) => lc(t.agent) === lc(active.agent)) : undefined;
  const activePersona = active.kind === 'persona' ? people.find((p) => lc(p.agent) === lc(active.agent)) : undefined;
  const triggerName =
    active.kind === 'org' ? (activeOrg?.name ? nameLabel(activeOrg.name) : short(active.org))
    : active.kind === 'service' ? (activeService?.name ? nameLabel(activeService.name) : short(active.agent))
    // A PERSONA NAMES ITSELF IN THE TRIGGER. It used to fall through to `personLabel` — the connected
    // person — so selecting another of your names put THEIR name back in the button and the switch looked
    // as though it had been refused.
    : active.kind === 'persona' ? (activePersona?.name ? nameLabel(activePersona.name) : short(active.agent))
    : personLabel;
  // spec 318 / 398 §4.4: the caption states the RELATIONSHIP truthfully — a member org is authority-only (never
  // custody), an org not in the list at all is a guest visit — from the ONE function every basis line renders from.
  const caption = actingBasis({
    active, self: { address: agentAddress ?? '' }, classOf: (k) => agentClassOf(k as Parameters<typeof agentClassOf>[0]),
    // `name` too — `BasisLine` has always passed it and this did not, so every caption that names an agent
    // fell back to its generic: a persona read "acting as another name of yours" when it could have said
    // which, and a stewarded org read "acting for this agent".
    agents: agents.map((a) => ({ agent: a.agent, kind: a.kind, ...(a.name ? { name: nameLabel(a.name) } : {}), ...(a.relationship ? { relationship: a.relationship } : {}) })),
  }).caption;

  const go = (href: string) => { router.push(href); setOpen(false); };
  // Your profile photo stands for you — on the trigger while you are in your own home, and on your row. Never for
  // another name of yours: that name is not you, so it does not wear your face.
  const photo = useOwnPhoto(acting ? null : agentAddress);
  const face = (px: number) => photo
    // eslint-disable-next-line @next/next/no-img-element -- a data-URL photo from the vault profile
    ? <img src={photo} alt="" aria-hidden width={px} height={px} style={{ width: px, height: px, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
    : <UserIcon size={px - 1} />;

  const Row = ({ icon, title, sub, activeRow, onClick }: {
    icon: React.ReactNode; title: string; sub: string; activeRow: boolean; onClick: () => void;
  }) => (
    <button
      onClick={onClick}
      style={{
        display: 'flex', alignItems: 'center', gap: '.55rem', width: '100%', textAlign: 'left',
        padding: '.5rem .6rem', border: 'none', borderRadius: 8, minHeight: 0,
        background: activeRow ? 'var(--color-amber-50)' : 'transparent',
        color: activeRow ? 'var(--color-amber-800)' : 'var(--color-text-primary)',
        cursor: 'pointer', fontWeight: 400,
      }}
    >
      {icon}
      <span style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }}>
        <span style={{ fontWeight: 600, fontSize: '.85rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</span>
        <span style={{ fontSize: '.7rem', opacity: 0.6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{sub}</span>
      </span>
      {activeRow && <CheckIcon size={15} />}
    </button>
  );

  const heading = (text: string) => (
    <div style={{ fontSize: '.66rem', fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', opacity: 0.55, padding: '.5rem .6rem .15rem' }}>
      {text}
    </div>
  );

  return (
    <div style={{ marginLeft: '.35rem' }}>
      <Popover
        open={open}
        onOpenChange={setOpen}
        panelStyle={{ width: 300, maxHeight: '70vh', overflowY: 'auto' }}
        trigger={(p) => (
          <button
            {...p}
            aria-label="Switch workspace"
            style={{
              display: 'flex', alignItems: 'center', gap: '.5rem', padding: '.3rem .6rem', minHeight: 0,
              background: 'var(--color-surface)', border: '1px solid var(--color-border-strong)', borderRadius: 8,
              color: 'var(--color-text-primary)', cursor: 'pointer', fontWeight: 400, maxWidth: 260,
            }}
          >
            {active.kind === 'org' ? <BuildingIcon size={16} /> : active.kind === 'service' ? <LandmarkIcon size={16} /> : active.kind === 'person' ? face(18) : <UserIcon size={16} />}
            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, maxWidth: 200 }}>
              <span style={{ fontWeight: 650, fontSize: '.84rem', lineHeight: 1.15, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 170 }}>
                {triggerName}
              </span>
              <span style={{ fontSize: '.66rem', opacity: 0.6, lineHeight: 1.1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 190 }}>{caption}</span>
            </span>
            <span aria-hidden style={{ opacity: 0.5, fontSize: '.7rem' }}>▾</span>
          </button>
        )}
      >
        {heading('Your smart agents')}
        <Row
          icon={acting ? <UserIcon size={17} /> : face(20)}
          title={acting ? 'Return to your home' : personLabel}
          sub={acting ? 'leave this name — back to you' : (personName && agentName ? `person · ${handleLabel}` : 'person · your home')}
          activeRow={!acting && active.kind === 'person'}
          onClick={() => { if (acting) void returnToYourHome(); else go('/'); }}
        />

        {/* EACH IS A NAME OF YOURS, not something you look after: the caption says whose vault it is rather
            than the "you → …" lineage an org row carries, because there is no chain of authority to draw
            between you and yourself. */}
        {people.length > 0 && heading('Other people of yours')}
        {enterError && <div role="alert" style={{ fontSize: '.74rem', color: 'var(--color-danger, #b42318)', padding: '.2rem .6rem' }}>{enterError}</div>}
        {people.map((who) => (
          <Row
            key={who.agent}
            icon={<UserIcon size={17} />}
            title={who.name ? nameLabel(who.name) : short(who.agent)}
            sub="person · enter as this name of yours"
            activeRow={active.kind === 'persona' && lc(active.agent) === lc(who.agent)}
            // ENTER AS this name (spec 425): switch the whole Home to a session that ACTS AS this persona, so its
            // Work, contacts and grants read ITS data, not yours under its name. Steer-verified server-side
            // (demo-signin { as } accepts only a `self` of yours). "Return to your home" (above) brings you back.
            onClick={() => void enterAs(who.agent)}
          />
        ))}

        {orgs.length > 0 && heading('Organizations you steward')}
        {orgs.map((o) => (
          <Row
            key={o.agent}
            icon={<BuildingIcon size={17} />}
            title={o.name ? nameLabel(o.name) : short(o.agent)}
            sub={`${orgKindWordOf(o.kind)} · you → ${o.name ? nameLabel(o.name) : 'unnamed'}`}
            activeRow={active.kind === 'org' && lc(active.org) === lc(o.agent)}
            onClick={() => go(orgHref(o.agent, 'overview'))}
          />
        ))}

        {memberOrgs.length > 0 && heading('Organizations you belong to')}
        {memberOrgs.map((o) => (
          <Row
            key={o.agent}
            icon={<BuildingIcon size={17} />}
            title={o.name ? nameLabel(o.name) : short(o.agent)}
            sub={`${orgKindWordOf(o.kind)} · member (no custody)`}
            activeRow={active.kind === 'org' && lc(active.org) === lc(o.agent)}
            onClick={() => go(orgHref(o.agent, 'discussions'))}
          />
        ))}

        {services.length > 0 && heading('Services you manage')}
        {services.map((t) => (
          <Row
            key={t.agent}
            icon={<LandmarkIcon size={17} />}
            title={t.name ? nameLabel(t.name) : short(t.agent)}
            sub={lineageFor(t)}
            activeRow={active.kind === 'service' && lc(active.agent) === lc(t.agent)}
            onClick={() => go(serviceHref(t.agent))}
          />
        ))}

        <div style={{ borderTop: '1px solid var(--color-border)', margin: '.4rem 0' }} />
        <button
          onClick={() => go('/agents')}
          style={{
            display: 'block', width: '100%', textAlign: 'left', padding: '.45rem .6rem', minHeight: 0,
            background: 'transparent', border: 'none', color: 'var(--color-amber-700)', fontWeight: 600, fontSize: '.82rem', cursor: 'pointer',
          }}
        >
          Create an organization or service
        </button>
      </Popover>
    </div>
  );
}
